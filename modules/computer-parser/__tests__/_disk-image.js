/**
 * Shared synthetic disk for Computer Parser tests (example data only):
 * 6 MiB MBR disk, P1 FAT16 at LBA 2048 (type 0x06), P2 NTFS at LBA 8192 (type 0x07).
 */
'use strict';
const { MiB, mbrEntry, makeFat16 } = require('./_fat-image');
const ntfs = require('./_ntfs-image');

const f16 = makeFat16();
const FAT_LBA = 2048, NT_LBA = 8192;
const disk = Buffer.alloc(6 * MiB);
f16.buf.copy(disk, FAT_LBA * 512);
ntfs.img.copy(disk, NT_LBA * 512);
mbrEntry(disk, 0, 0, 0x80, 0x06, FAT_LBA, f16.buf.length / 512);
mbrEntry(disk, 0, 1, 0, 0x07, NT_LBA, ntfs.img.length / 512);

module.exports = { disk, f16, ntfs, FAT_LBA, NT_LBA };
