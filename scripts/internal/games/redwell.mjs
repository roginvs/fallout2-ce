export default {
    id: "redwell",
    displayName: "Fallout: Redwell",
    folder: "FalloutRedwellDemo",
    repository: "HogLord69/Fallout-Redwell-Demo",
    assetPattern: /^Fallout-Redwell-Demo-.*\.zip$/i,
    archiveRoot: "FOC Demo",
    unpackDatThreshold: 8 * 1024 ** 2,
    maxUnpackedBytes: 10 * 1024 ** 3,
    maxEntries: 200_000,
    minFreeBytes: 1024 ** 3,
    maxTableBytes: 64 * 1024 ** 2,
    maxDownloadBytes: 2 * 1024 ** 3,
};
