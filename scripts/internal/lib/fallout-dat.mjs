import { createInflate } from "node:zlib";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { relativePath } from "./archive-paths.mjs";

// Fallout 2 DAT only: little-endian footer/tree and zlib-compressed records.
// Compared with Falltergeist dat-unpacker and tools/dat_archive.cc.
// Status/constraints: scripts/README.md and docs/redwell-web-update-plan.md.
// No Fallout 1 LZSS or remote nested-DAT sequential replay in this version.
export async function openDat(source, profile) {
    if (source.size < 12 || source.size > 0xffffffff)
        throw new Error("Invalid DAT size");
    const footer = await source.read(source.size - 8, 8);
    const treeSize = footer.readUInt32LE(0);
    if (
        footer.readUInt32LE(4) !== source.size ||
        treeSize < 4 ||
        treeSize > profile.maxTableBytes ||
        treeSize > source.size - 8
    ) {
        throw new Error("Invalid DAT footer/table bounds");
    }
    const start = source.size - treeSize - 8;
    const tree = await source.read(start, treeSize);
    const count = tree.readUInt32LE(0);
    if (count > profile.maxEntries) throw new Error("Too many DAT entries");
    let offset = 4;
    const entries = [];
    for (let i = 0; i < count; i++) {
        if (offset + 4 > tree.length) throw new Error("Truncated DAT name");
        const length = tree.readUInt32LE(offset);
        offset += 4;
        if (!length || length > 4096 || offset + length + 13 > tree.length)
            throw new Error("Invalid DAT entry");
        const name = relativePath(
            new TextDecoder("windows-1251")
                .decode(tree.subarray(offset, offset + length))
                .toLowerCase(),
        );
        offset += length;
        const compressed = tree[offset++];
        const size = tree.readUInt32LE(offset);
        offset += 4;
        const packed = tree.readUInt32LE(offset);
        offset += 4;
        const dataOffset = tree.readUInt32LE(offset);
        offset += 4;
        const stored = compressed ? packed : size;
        if (
            compressed > 1 ||
            dataOffset + stored > start ||
            size > profile.maxUnpackedBytes ||
            (size > 0 && stored === 0)
        ) {
            throw new Error(`Invalid DAT data bounds: ${name}`);
        }
        entries.push({
            name,
            size,
            stored,
            dataOffset,
            compressed: !!compressed,
        });
    }
    if (offset !== tree.length)
        throw new Error("Unexpected trailing DAT table bytes");
    return {
        entries,
        stream(entry) {
            const input = source.stream(entry.dataOffset, entry.stored);
            if (!entry.compressed) return input;
            // pipeline forwards both source and inflate errors to the consumer.
            const output = new PassThrough();
            pipeline(input, createInflate(), output).catch((err) =>
                output.destroy(err),
            );
            return output;
        },
    };
}
