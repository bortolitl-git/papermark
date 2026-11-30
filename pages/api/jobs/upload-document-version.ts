import { NextApiRequest, NextApiResponse } from "next";

import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { DocumentStorageType } from "@prisma/client";
import slugify from "@sindresorhus/slugify";
import path from "node:path";

import { getTeamS3ClientAndConfig } from "@/lib/files/aws-client";
import { copyFileToBucketServer } from "@/lib/files/copy-file-to-bucket-server";
import { newId } from "@/lib/id-helper";
import prisma from "@/lib/prisma";
import { log } from "@/lib/utils";
import { getSupportedContentType } from "@/lib/utils/get-content-type";

// Self-hosted only: lets a local script publish a new version of an existing
// document without a browser session. Authenticated with INTERNAL_API_KEY, the
// same key the other /api/jobs routes use. Three actions:
//   list    -> documents of a dataroom (folder path, name, primary version)
//   presign -> presigned PUT url for the new file
//   commit  -> creates the DocumentVersion and promotes it to primary
// It never creates, moves or removes documents.

export const config = {
  maxDuration: 60,
};

export default async function handle(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method Not Allowed" });
  }

  const token = req.headers.authorization?.split(" ")[1];
  if (
    !process.env.INTERNAL_API_KEY ||
    !token ||
    token !== process.env.INTERNAL_API_KEY
  ) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  const body = (req.body ?? {}) as Record<string, any>;
  const { action, teamId } = body;

  if (typeof teamId !== "string" || !teamId) {
    return res.status(400).json({ error: "teamId is required" });
  }

  try {
    if (action === "list") {
      const { dataroomId } = body;
      const dataroom = await prisma.dataroom.findUnique({
        where: { id: dataroomId, teamId },
        select: { id: true, name: true },
      });
      if (!dataroom) {
        return res.status(404).json({ error: "Dataroom not found" });
      }

      const rows = await prisma.dataroomDocument.findMany({
        where: { dataroomId },
        select: {
          folder: { select: { path: true, name: true } },
          document: {
            select: {
              id: true,
              name: true,
              versions: {
                where: { isPrimary: true },
                select: {
                  versionNumber: true,
                  fileSize: true,
                  contentType: true,
                  createdAt: true,
                },
              },
            },
          },
        },
      });

      return res.status(200).json({
        dataroom,
        documents: rows.map((r) => ({
          id: r.document.id,
          name: r.document.name,
          folderPath: r.folder?.path ?? "/",
          versionNumber: r.document.versions[0]?.versionNumber ?? null,
          fileSize:
            r.document.versions[0]?.fileSize != null
              ? Number(r.document.versions[0].fileSize)
              : null,
          contentType: r.document.versions[0]?.contentType ?? null,
          versionCreatedAt: r.document.versions[0]?.createdAt ?? null,
        })),
      });
    }

    const { documentId, contentType } = body;
    const document = await prisma.document.findUnique({
      where: { id: documentId, teamId },
      select: {
        id: true,
        advancedExcelEnabled: true,
        versions: {
          orderBy: { versionNumber: "desc" },
          take: 1,
          select: { versionNumber: true },
        },
      },
    });
    if (!document) {
      return res.status(404).json({ error: "Document not found" });
    }

    const type = getSupportedContentType(contentType);
    if (!type) {
      return res.status(400).json({ error: "Unsupported content type" });
    }

    const { client, config: s3 } = await getTeamS3ClientAndConfig(teamId);

    if (action === "presign") {
      const { name, ext } = path.parse(String(body.fileName ?? ""));
      if (!name || !ext) {
        return res.status(400).json({ error: "fileName is required" });
      }
      const slugifiedName = slugify(name) + ext;
      const key = `${teamId}/${newId("doc")}/${slugifiedName}`;
      const headers = {
        "Content-Type": contentType as string,
        "Content-Disposition": `attachment; filename="${slugifiedName}"`,
      };

      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket: s3.bucket,
          Key: key,
          ContentType: headers["Content-Type"],
          ContentDisposition: headers["Content-Disposition"],
        }),
        { expiresIn: 600 },
      );

      return res.status(200).json({ url, key, headers });
    }

    if (action === "commit") {
      const { key, numPages } = body;
      if (typeof key !== "string" || !key.startsWith(`${teamId}/`)) {
        return res.status(400).json({ error: "Invalid key" });
      }

      // The file must already be in the bucket; its size is read from there.
      const head = await client.send(
        new HeadObjectCommand({ Bucket: s3.bucket, Key: key }),
      );
      const fileSize = head.ContentLength ?? 0;
      if (!fileSize) {
        return res.status(400).json({ error: "Uploaded file not found" });
      }

      const version = await prisma.documentVersion.create({
        data: {
          documentId: document.id,
          file: key,
          originalFile: key,
          type,
          storageType: DocumentStorageType.S3_PATH,
          numPages:
            !document.advancedExcelEnabled &&
            Number.isInteger(numPages) &&
            numPages > 0
              ? numPages
              : 1,
          isPrimary: true,
          versionNumber: (document.versions[0]?.versionNumber ?? 0) + 1,
          contentType,
          fileSize,
        },
      });

      await prisma.documentVersion.updateMany({
        where: { documentId: document.id, id: { not: version.id } },
        data: { isPrimary: false },
      });

      // Same as the session route: a sheet in advanced Excel mode is served
      // from the public bucket, so the new file has to be copied there too.
      let advancedCopy: boolean | null = null;
      if (type === "sheet" && document.advancedExcelEnabled) {
        const copied = await copyFileToBucketServer({
          filePath: key,
          storageType: DocumentStorageType.S3_PATH,
          teamId,
        });
        advancedCopy = !!copied.data;
      }

      return res.status(200).json({
        advancedCopy,
        documentId: document.id,
        versionId: version.id,
        versionNumber: version.versionNumber,
        fileSize,
      });
    }

    return res.status(400).json({ error: "Invalid action" });
  } catch (error) {
    log({
      message: `upload-document-version failed (${action}): ${error}`,
      type: "error",
    });
    return res.status(500).json({ error: (error as Error).message });
  }
}
