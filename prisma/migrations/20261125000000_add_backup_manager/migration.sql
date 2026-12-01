-- CreateTable
CREATE TABLE `BackupRecord` (
    `id` VARCHAR(191) NOT NULL,
    `filename` VARCHAR(191) NOT NULL,
    `scopeLabel` VARCHAR(191) NOT NULL,
    `moduleIds` TEXT NOT NULL,
    `format` VARCHAR(191) NOT NULL,
    `sizeBytes` INTEGER NOT NULL,
    `tableCount` INTEGER NOT NULL DEFAULT 0,
    `rowCount` INTEGER NOT NULL DEFAULT 0,
    `createdById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `BackupRecord_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RestoreRecord` (
    `id` VARCHAR(191) NOT NULL,
    `filename` VARCHAR(191) NOT NULL,
    `sourceType` VARCHAR(191) NOT NULL,
    `mode` VARCHAR(191) NOT NULL,
    `safetyBackup` VARCHAR(191) NULL,
    `status` VARCHAR(191) NOT NULL,
    `message` TEXT NULL,
    `createdById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `RestoreRecord_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
