import { NextApiRequest, NextApiResponse } from "next";

import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { DocumentStorageType, ItemType } from "@prisma/client";
import slugify from "@sindresorhus/slugify";
import path from "node:path";

import { processDocument } from "@/lib/api/documents/process-document";
import { getTeamS3ClientAndConfig } from "@/lib/files/aws-client";
import { copyFileToBucketServer } from "@/lib/files/copy-file-to-bucket-server";
import { deleteFile } from "@/lib/files/delete-file-server";
import { newId } from "@/lib/id-helper";
import prisma from "@/lib/prisma";
import { log } from "@/lib/utils";
import {
  getSupportedContentType,
  supportsAdvancedExcelMode,
} from "@/lib/utils/get-content-type";

// Self-hosted only: lets a local script manage dataroom documents without a
// browser session. Authenticated with INTERNAL_API_KEY, the same key the other
// /api/jobs routes use. Actions:
//   list    -> documents and folders of a dataroom
//   presign -> presigned PUT url for a file (new version or new document)
//   commit  -> creates the DocumentVersion and promotes it to primary
//   create  -> creates a document from an uploaded file and adds it to a
//              dataroom folder, with the folder's group permissions
//   mkdir   -> creates a dataroom folder, with its parent's group permissions
//   remove  -> takes a document out of a dataroom (it stays in All Documents)
//   delete  -> deletes a document for good, files included; the caller has to
//              send the document's exact name as confirmName
// It never moves documents and never sends notifications.

// A new item gets the same viewer-group and permission-group access as the
// folder it is created in. Root items (no folder) get none, as in the UI when
// nothing is ticked. Anything finer is set in the dashboard afterwards.
async function inheritGroupPermissions(
  sourceFolderId: string | null,
  itemId: string,
  itemType: ItemType,
) {
  if (!sourceFolderId) return { viewerGroups: 0, permissionGroups: 0 };
  const where = { itemId: sourceFolderId, itemType: ItemType.DATAROOM_FOLDER };
  const [viewer, permission] = await Promise.all([
    prisma.viewerGroupAccessControls.findMany({
      where,
      select: { groupId: true, canView: true, canDownload: true },
    }),
    prisma.permissionGroupAccessControls.findMany({
      where,
      select: {
        groupId: true,
        canView: true,
        canDownload: true,
        canDownloadOriginal: true,
      },
    }),
  ]);
  await prisma.$transaction([
    prisma.viewerGroupAccessControls.createMany({
      data: viewer.map((v) => ({ ...v, itemId, itemType })),
      skipDuplicates: true,
    }),
    prisma.permissionGroupAccessControls.createMany({
      data: permission.map((v) => ({ ...v, itemId, itemType })),
      skipDuplicates: true,
    }),
  ]);
  return { viewerGroups: viewer.length, permissionGroups: permission.length };
}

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
        select: {
          id: true,
          name: true,
          folders: { select: { id: true, path: true, name: true } },
          _count: { select: { viewerGroups: true, permissionGroups: true } },
        },
      });
      if (!dataroom) {
        return res.status(404).json({ error: "Dataroom not found" });
      }

      const rows = await prisma.dataroomDocument.findMany({
        where: { dataroomId },
        select: {
          id: true,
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
        dataroom: { id: dataroom.id, name: dataroom.name },
        groups: dataroom._count,
        folders: dataroom.folders
          .map((f) => ({ path: f.path, name: f.name }))
          .sort((a, b) => a.path.localeCompare(b.path)),
        documents: rows.map((r) => ({
          id: r.document.id,
          dataroomDocumentId: r.id,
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

    if (action === "mkdir") {
      const { dataroomId } = body;
      const name = String(body.name ?? "").trim();
      const parentPath = String(body.parentPath ?? "/");
      if (!name) {
        return res.status(400).json({ error: "name is required" });
      }
      const dataroom = await prisma.dataroom.findUnique({
        where: { id: dataroomId, teamId },
        select: { id: true },
      });
      if (!dataroom) {
        return res.status(404).json({ error: "Dataroom not found" });
      }
      let parentId: string | null = null;
      if (parentPath !== "/") {
        const parent = await prisma.dataroomFolder.findUnique({
          where: { dataroomId_path: { dataroomId, path: parentPath } },
          select: { id: true },
        });
        if (!parent) {
          return res.status(400).json({ error: "Parent folder not found" });
        }
        parentId = parent.id;
      }
      const folderPath =
        (parentPath === "/" ? "" : parentPath) + "/" + slugify(name);
      const existing = await prisma.dataroomFolder.findUnique({
        where: { dataroomId_path: { dataroomId, path: folderPath } },
        select: { id: true },
      });
      if (existing) {
        return res
          .status(409)
          .json({ error: "Folder already exists", path: folderPath });
      }
      const folder = await prisma.dataroomFolder.create({
        data: { name, path: folderPath, parentId, dataroomId },
      });
      const inherited = await inheritGroupPermissions(
        parentId,
        folder.id,
        ItemType.DATAROOM_FOLDER,
      );
      return res.status(201).json({ path: folder.path, name, inherited });
    }

    if (action === "remove") {
      const { dataroomId, documentId } = body;
      const row = await prisma.dataroomDocument.findFirst({
        where: { dataroomId, documentId, dataroom: { teamId } },
        select: { id: true, document: { select: { name: true } } },
      });
      if (!row) {
        return res.status(404).json({ error: "Document not in dataroom" });
      }
      await prisma.dataroomDocument.delete({ where: { id: row.id } });
      return res
        .status(200)
        .json({ removed: documentId, name: row.document.name });
    }

    if (action === "delete") {
      const { documentId, confirmName } = body;
      const doc = await prisma.document.findUnique({
        where: { id: documentId, teamId },
        select: {
          id: true,
          name: true,
          type: true,
          versions: { select: { file: true, storageType: true } },
        },
      });
      if (!doc) {
        return res.status(404).json({ error: "Document not found" });
      }
      if (typeof confirmName !== "string" || confirmName !== doc.name) {
        return res
          .status(400)
          .json({ error: "confirmName does not match the document name" });
      }
      if (doc.type !== "notion") {
        for (const version of doc.versions) {
          await deleteFile({
            type: version.storageType,
            data: version.file,
            teamId,
          });
        }
      }
      await prisma.document.delete({ where: { id: doc.id } });
      return res.status(200).json({
        deleted: doc.id,
        name: doc.name,
        versions: doc.versions.length,
      });
    }

    const { contentType } = body;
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

    // commit and create both need the uploaded file to be in the bucket
    const { key, numPages } = body;
    if (typeof key !== "string" || !key.startsWith(`${teamId}/`)) {
      return res.status(400).json({ error: "Invalid key" });
    }
    const head = await client.send(
      new HeadObjectCommand({ Bucket: s3.bucket, Key: key }),
    );
    const fileSize = head.ContentLength ?? 0;
    if (!fileSize) {
      return res.status(400).json({ error: "Uploaded file not found" });
    }
    const pages = Number.isInteger(numPages) && numPages > 0 ? numPages : 1;

    if (action === "create") {
      const { dataroomId, folderPath } = body;
      const name = String(body.name ?? "").trim();
      if (!name) {
        return res.status(400).json({ error: "name is required" });
      }

      const dataroom = await prisma.dataroom.findUnique({
        where: { id: dataroomId, teamId },
        select: {
          id: true,
          _count: { select: { viewerGroups: true, permissionGroups: true } },
        },
      });
      if (!dataroom) {
        return res.status(404).json({ error: "Dataroom not found" });
      }

      let folderId: string | null = null;
      if (folderPath && folderPath !== "/") {
        const folder = await prisma.dataroomFolder.findUnique({
          where: { dataroomId_path: { dataroomId, path: folderPath } },
          select: { id: true },
        });
        if (!folder) {
          return res
            .status(400)
            .json({ error: "Folder not found in dataroom" });
        }
        folderId = folder.id;
      }

      const sameName = await prisma.dataroomDocument.findFirst({
        where: { dataroomId, document: { name } },
        select: { documentId: true },
      });
      if (sameName) {
        return res.status(409).json({
          error: "A document with this name is already in the dataroom",
          documentId: sameName.documentId,
        });
      }

      const team = await prisma.team.findUnique({
        where: { id: teamId },
        select: {
          plan: true,
          enableExcelAdvancedMode: true,
          users: {
            where: { role: "ADMIN" },
            select: { userId: true },
            take: 1,
          },
        },
      });
      if (!team) {
        return res.status(404).json({ error: "Team not found" });
      }

      const created = await processDocument({
        documentData: {
          name,
          key,
          storageType: DocumentStorageType.S3_PATH,
          numPages: pages,
          supportedFileType: type,
          contentType,
          fileSize,
          enableExcelAdvancedMode:
            type === "sheet" &&
            team.enableExcelAdvancedMode &&
            supportsAdvancedExcelMode(contentType),
        },
        teamId,
        userId: team.users[0]?.userId,
        teamPlan: team.plan,
      });

      const row = await prisma.dataroomDocument.create({
        data: { dataroomId, documentId: created.id, folderId },
      });

      const inherited = await inheritGroupPermissions(
        folderId,
        row.id,
        ItemType.DATAROOM_DOCUMENT,
      );

      return res.status(201).json({
        documentId: created.id,
        dataroomDocumentId: row.id,
        fileSize,
        groups: dataroom._count,
        inherited,
      });
    }

    const { documentId } = body;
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

    if (action === "commit") {
      const version = await prisma.documentVersion.create({
        data: {
          documentId: document.id,
          file: key,
          originalFile: key,
          type,
          storageType: DocumentStorageType.S3_PATH,
          numPages: document.advancedExcelEnabled ? 1 : pages,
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
