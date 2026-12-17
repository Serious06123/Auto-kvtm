const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const Jimp = require('jimp')
const { cv } = require('opencv-wasm')

const SCALE_FACTOR = 1.28 // 1280 / 1000 from Gate 0 scaling law: renderScale = min(W/1280, H/600)
const REPO_ROOT = path.resolve(__dirname, '..')
const ITEM_DIR = path.resolve(REPO_ROOT, 'server/src/games/sky-garden/item')
const BACKUP_DIR = path.resolve(REPO_ROOT, 'server/src/games/sky-garden/item_backup_1000')
const META_PATH = path.resolve(ITEM_DIR, '.template_meta.json')
const KLICKR_TEMPLATES_DIR = 'E:/Auto-kvtm-klickr/core/kvtm/src/main/assets/templates_720'

const EXTRA_KEYS_TO_IMPORT = ['shop_button.png']

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

async function scalePngLanczos(srcPath, dstPath, factor) {
    const img = await Jimp.read(srcPath)
    const targetW = Math.max(8, Math.round(img.bitmap.width * factor))
    const targetH = Math.max(8, Math.round(img.bitmap.height * factor))

    let srcMat = null
    let dstMat = null
    try {
        srcMat = cv.matFromImageData(img.bitmap)
        dstMat = new cv.Mat()
        const interp = factor < 1 ? cv.INTER_AREA : (cv.INTER_LANCZOS4 ?? cv.INTER_CUBIC)
        cv.resize(srcMat, dstMat, new cv.Size(targetW, targetH), 0, 0, interp)

        const outImg = new Jimp({
            data: Buffer.from(dstMat.data),
            width: targetW,
            height: targetH,
        })
        await outImg.writeAsync(dstPath)
        return { width: targetW, height: targetH, origWidth: img.bitmap.width, origHeight: img.bitmap.height }
    } finally {
        srcMat && srcMat.delete()
        dstMat && dstMat.delete()
    }
}

async function main() {
    const force = process.argv.includes('--force')
    if (fs.existsSync(META_PATH) && !force) {
        const existing = JSON.parse(fs.readFileSync(META_PATH, 'utf8'))
        if (existing && existing.version === 2) {
            console.log(`[migrate_templates_1x] Already migrated to v2 (${Object.keys(existing.templates || {}).length} templates). Pass --force to re-run from backup.`)
            return
        }
    }

    if (!fs.existsSync(ITEM_DIR)) {
        throw new Error(`Item directory not found: ${ITEM_DIR}`)
    }

    // 1. Ensure clean backup of original 1000x1000 templates before touching anything
    if (!fs.existsSync(BACKUP_DIR)) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true })
        const originalFiles = fs.readdirSync(ITEM_DIR).filter((f) => f.toLowerCase().endsWith('.png'))
        for (const file of originalFiles) {
            fs.copyFileSync(path.join(ITEM_DIR, file), path.join(BACKUP_DIR, file))
        }
        console.log(`[migrate_templates_1x] Backed up ${originalFiles.length} legacy 1000x1000 templates to ${BACKUP_DIR}`)
    } else {
        console.log(`[migrate_templates_1x] Using existing legacy backup at ${BACKUP_DIR}`)
    }

    const hasKlickrDir = fs.existsSync(KLICKR_TEMPLATES_DIR)
    const sourceFiles = fs.readdirSync(BACKUP_DIR).filter((f) => f.toLowerCase().endsWith('.png')).sort()

    const manifest = {
        version: 2,
        baseScale: '1.0x (1280x600 design)',
        scalingLaw: 'min(W / 1280, H / 600)',
        migratedAt: new Date().toISOString(),
        templates: {},
    }

    let copiedFromKlickr = 0
    let scaledLanczos = 0

    for (const file of sourceFiles) {
        const srcBackup = path.join(BACKUP_DIR, file)
        const dstPath = path.join(ITEM_DIR, file)
        const klickPath = hasKlickrDir ? path.join(KLICKR_TEMPLATES_DIR, file) : null

        if (klickPath && fs.existsSync(klickPath)) {
            fs.copyFileSync(klickPath, dstPath)
            const img = await Jimp.read(dstPath)
            manifest.templates[file] = {
                source: 'klickr_templates_720',
                width: img.bitmap.width,
                height: img.bitmap.height,
                sha256: sha256File(dstPath),
            }
            copiedFromKlickr++
        } else {
            const info = await scalePngLanczos(srcBackup, dstPath, SCALE_FACTOR)
            manifest.templates[file] = {
                source: 'pc_backup_scaled_1.28x_lanczos',
                origWidth: info.origWidth,
                origHeight: info.origHeight,
                width: info.width,
                height: info.height,
                sha256: sha256File(dstPath),
            }
            scaledLanczos++
        }
    }

    // Import bonus verified templates (e.g., shop_button.png fallback)
    let importedExtras = 0
    if (hasKlickrDir) {
        for (const extra of EXTRA_KEYS_TO_IMPORT) {
            const srcExtra = path.join(KLICKR_TEMPLATES_DIR, extra)
            const dstExtra = path.join(ITEM_DIR, extra)
            if (fs.existsSync(srcExtra)) {
                fs.copyFileSync(srcExtra, dstExtra)
                const img = await Jimp.read(dstExtra)
                manifest.templates[extra] = {
                    source: 'klickr_templates_720_extra',
                    width: img.bitmap.width,
                    height: img.bitmap.height,
                    sha256: sha256File(dstExtra),
                }
                importedExtras++
            }
        }
    }

    fs.writeFileSync(META_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    console.log(
        `[migrate_templates_1x] Done: ${copiedFromKlickr} from templates_720, ${scaledLanczos} scaled 1.28x (Lanczos4), ${importedExtras} extra. Total: ${Object.keys(manifest.templates).length}`
    )
}

main().catch((err) => {
    console.error('[migrate_templates_1x] FAILED:', err)
    process.exit(1)
})
