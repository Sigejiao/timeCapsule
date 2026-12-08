import { NextResponse } from "next/server";
import { asc, eq } from "drizzle-orm";
import { auth } from "../../../src/auth.ts";
import { db } from "../../../src/db/client.ts";
import { notes } from "../../../src/db/schema.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZip(files: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const now = new Date();
  const dosTime =
    (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate =
    ((Math.max(1980, now.getFullYear()) - 1980) << 9) |
    ((now.getMonth() + 1) << 5) |
    now.getDate();

  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(file.content, "utf8");
    const compressed = (awaitlessDeflate(data));
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

import { deflateRawSync } from "node:zlib";
function awaitlessDeflate(data: Buffer): Buffer {
  return deflateRawSync(data);
}

export async function GET(request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  try {
    const rows = await db
      .select({
        id: notes.id,
        content: notes.content,
        createdAt: notes.createdAt,
        updatedAt: notes.updatedAt,
        status: notes.status,
        patternCard: notes.patternCard,
      })
      .from(notes)
      .where(eq(notes.userId, session.user.id))
      .orderBy(asc(notes.createdAt));

    const exportedNotes = rows.map((note) => ({
      id: note.id,
      content: note.content,
      createdAt: note.createdAt.toISOString(),
      updatedAt: note.updatedAt.toISOString(),
      status: note.status,
      patternCard: note.patternCard ?? null,
    }));

    const files = [
      {
        name: "README.md",
        content:
          "# 时间胶囊日记备份\n\n" +
          `共导出 ${exportedNotes.length} 篇日记。\n\n` +
          "- notes/：每篇日记对应一个 Markdown 文件，便于阅读和导入笔记软件。\n" +
          "- backup.json：结构化完整备份，包含日记正文、时间、状态和模式卡。\n\n" +
          "本备份不包含账号凭据、向量 Embedding 等内部数据。\n",
      },
      ...exportedNotes.map((note, index) => {
        const date = note.createdAt.slice(0, 10);
        const safeId = note.id.replace(/[^a-zA-Z0-9-]/g, "");
        const pattern = note.patternCard
          ? `\n\n## 模式卡\n\n${Object.entries(note.patternCard)
              .map(([key, value]) => `- **${key}**：${Array.isArray(value) ? value.join("、") : value}`)
              .join("\n")}\n`
          : "";
        return {
          name: `notes/${date}-${String(index + 1).padStart(4, "0")}-${safeId}.md`,
          content:
            `# ${date}\n\n` +
            `- 创建时间：${note.createdAt}\n` +
            `- 最后更新：${note.updatedAt}\n` +
            `- 状态：${note.status}\n\n---\n\n` +
            note.content +
            pattern +
            "\n",
        };
      }),
      {
        name: "backup.json",
        content: JSON.stringify(
          { exportedAt: new Date().toISOString(), noteCount: exportedNotes.length, notes: exportedNotes },
          null,
          2,
        ),
      },
    ];

    const zip = createZip(files);
    return new Response(new Uint8Array(zip), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="time-capsule-export.zip"; filename*=UTF-8\'\'time-capsule-export.zip',
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    console.error("导出日记失败：", error);
    return NextResponse.json({ error: "导出失败，请稍后重试" }, { status: 500 });
  }
}
