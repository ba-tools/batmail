import { describe, expect, it } from "vitest";
import { assessAttachmentRisk, nameRisks, zipEntries } from "@/modules/attachments/domain/attachment-risk";

/** A minimal zip: local headers aren't read, only the central directory. */
function zip(entries: Array<{ name: string; encrypted?: boolean }>) {
  const encoder = new TextEncoder();
  const central: Uint8Array[] = [];
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const record = new Uint8Array(46 + name.length);
    const view = new DataView(record.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(8, entry.encrypted ? 1 : 0, true);
    view.setUint16(28, name.length, true);
    record.set(name, 46);
    central.push(record);
  }
  const head = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...new Array(26).fill(0)]);
  const directorySize = central.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, directorySize, true);
  endView.setUint32(16, head.length, true);
  const bytes = new Uint8Array(head.length + directorySize + end.length);
  bytes.set(head, 0);
  let offset = head.length;
  for (const part of central) {
    bytes.set(part, offset);
    offset += part.length;
  }
  bytes.set(end, offset);
  return bytes;
}

const plain = new TextEncoder().encode("hello");

describe("risky-file rules", () => {
  it("leaves ordinary files alone", () => {
    for (const name of ["report.pdf", "photo.JPG", "notes.txt", "budget.xlsx", "slides.pptx", "archive.tar.gz", "v1.2.final.docx"]) {
      expect(assessAttachmentRisk({ filename: name, bytes: plain }), name).toEqual([]);
    }
  });

  it("flags programs and scripts by name", () => {
    expect(nameRisks("setup.exe")).toEqual(["EXECUTABLE"]);
    expect(nameRisks("Installer.MSI")).toEqual(["EXECUTABLE"]);
    expect(nameRisks("run.ps1")).toEqual(["SCRIPT"]);
    expect(nameRisks("shortcut.lnk")).toEqual(["SCRIPT"]);
    expect(nameRisks("page.hta")).toEqual(["SCRIPT"]);
    // Windows ignores trailing dots and spaces.
    expect(nameRisks("evil.exe. ")).toEqual(["EXECUTABLE"]);
  });

  it("flags macro-enabled Office files, by name and by content", () => {
    expect(nameRisks("Budget.xlsm")).toEqual(["MACROS"]);
    expect(assessAttachmentRisk({ filename: "report.docx", bytes: zip([{ name: "word/document.xml" }, { name: "word/vbaProject.bin" }]) })).toEqual(["MACROS"]);
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new TextEncoder().encode("x_\u0000V\u0000B\u0000A\u0000_\u0000P\u0000R\u0000O\u0000J\u0000E\u0000C\u0000T\u0000")]);
    expect(assessAttachmentRisk({ filename: "old.doc", bytes: ole })).toEqual(["MACROS"]);
  });

  it("flags double extensions and padded names", () => {
    expect(nameRisks("invoice.pdf.exe")).toEqual(["EXECUTABLE", "DOUBLE_EXTENSION"]);
    expect(nameRisks("photo.jpg.js")).toEqual(["SCRIPT", "DOUBLE_EXTENSION"]);
    expect(nameRisks("document          .scr")).toEqual(["EXECUTABLE", "DOUBLE_EXTENSION"]);
    // A version number isn't a disguise.
    expect(nameRisks("tool.v2.exe")).toEqual(["EXECUTABLE"]);
  });

  it("flags hidden direction characters, and sees the real ending behind them", () => {
    // "invoice‮fdp.exe" displays as "invoiceexe.pdf".
    expect(nameRisks("invoice‮fdp.exe")).toEqual(["HIDDEN_CHARACTERS", "EXECUTABLE"]);
    expect(nameRisks("report⁦.pdf")).toEqual(["HIDDEN_CHARACTERS"]);
  });

  it("reads a program's bytes whatever it is called", () => {
    expect(assessAttachmentRisk({ filename: "photo.jpg", bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0]) })).toEqual(["EXECUTABLE"]);
    expect(assessAttachmentRisk({ filename: "readme", bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46]) })).toEqual(["EXECUTABLE"]);
    expect(assessAttachmentRisk({ filename: "notes.txt", bytes: new TextEncoder().encode("#!/bin/sh\nrm -rf ~") })).toEqual(["SCRIPT"]);
  });

  it("looks inside zips", () => {
    expect(zipEntries(zip([{ name: "a.txt" }, { name: "b/" }]))).toEqual([
      { name: "a.txt", encrypted: false },
      { name: "b/", encrypted: false },
    ]);
    expect(assessAttachmentRisk({ filename: "photos.zip", bytes: zip([{ name: "a.jpg" }, { name: "b.png" }]) })).toEqual([]);
    expect(assessAttachmentRisk({ filename: "docs.zip", bytes: zip([{ name: "readme.txt" }, { name: "docs/invoice.pdf.exe" }]) })).toEqual(["ARCHIVE_CONTAINS_RISKY"]);
    expect(assessAttachmentRisk({ filename: "secret.zip", bytes: zip([{ name: "a.pdf", encrypted: true }]) })).toEqual(["ARCHIVE_ENCRYPTED"]);
    // A truncated zip is read as far as it goes: no crash, no verdict.
    expect(zipEntries(zip([{ name: "a.txt" }]).subarray(0, 40))).toBeNull();
  });

  it("flags archives it can't look inside", () => {
    expect(nameRisks("files.rar")).toEqual(["ARCHIVE_UNINSPECTABLE"]);
    expect(assessAttachmentRisk({ filename: "files.bin", bytes: new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) })).toEqual(["ARCHIVE_UNINSPECTABLE"]);
  });

  it("flags disk images", () => {
    expect(nameRisks("Update.iso")).toEqual(["DISK_IMAGE"]);
  });
});
