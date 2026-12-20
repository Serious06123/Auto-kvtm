const Jimp = require('jimp')
const { cv, cvTranslateError } = require('opencv-wasm')
const { logErrMsg } = require('../services/log')
const path = require('path')
const fs = require('fs')
const { P } = require('../services/params')
const { createGeometry } = require('./geometry')
const { getRoiAnchor } = require('../games/sky-garden/anchors')

const MAX_TEMPLATE_CACHE = 100
const MAX_SCALED_CACHE = 180
const rawTemplateCache = new Map() // resolvedPath -> { mtimeMs, mat (BGR 1.0x), luma }
const scaledTemplateCache = new Map() // `${resolvedPath}|${scaleMilli}` -> { resolvedPath, mtimeMs, scaleMilli, mat (BGR), luma }
const bugTemplateCache = new Map() // `${resolvedPath}|${scaleMilli}` -> { resolvedPath, name, mtimeMs, scaleMilli, normal, flipped, hsvMean }

const LAUNCHER_KEYS = new Set(['dang-nhap', 'game1', 'game', 'launcher-play', 'launcher-login'])
const SYSTEM_MULTI_SCALE_KEYS = new Set(['shop-gem', 'shop_button', 'thu-hoach', 'xuong-day', 'dang-nhap', 'game1', 'game'])
const FULLSCREEN_FALLBACK_KEYS = new Set(['shop-gem', 'shop_button', 'dang-nhap', 'game1', 'game'])
const KEY_THRESHOLD_CAPS = {
    'dang-nhap': 0.78,
    game1: 0.80,
    game: 0.80,
    'xuong-day': 0.76,
    'ghc-tich-xanh': 0.75,
    'ghc-don-thuong': 0.75,
    'ghc-giao-hang': 0.75,
    'ghc-ban': 0.75,
    'ghc-dang-cho': 0.75,
}

const ITEM_DIR_ABS = path.resolve(__dirname, '../games/sky-garden/item')
const ITEM_1000_DIR_ABS = path.resolve(__dirname, '../games/sky-garden/item_1000')

function resolveLegacy1000TemplatePath(itemFilePath) {
    if (!itemFilePath) return null
    const resolved = path.resolve(itemFilePath)
    if (path.dirname(resolved) !== ITEM_DIR_ABS) return null
    const legacyPath = path.join(ITEM_1000_DIR_ABS, path.basename(resolved))
    return fs.existsSync(legacyPath) ? legacyPath : null
}

function getTemplateBaseKey(itemFilePath) {
    if (!itemFilePath) return ''
    return path.basename(String(itemFilePath), path.extname(String(itemFilePath))).toLowerCase()
}

function computeMatBgrLuma(bgrMat) {
    const mean = cv.mean(bgrMat)
    return 0.114 * mean[0] + 0.587 * mean[1] + 0.299 * mean[2]
}

function jimpToBgrMat(jimpImg) {
    let rgba = null
    try {
        rgba = cv.matFromImageData(jimpImg.bitmap)
        const bgr = new cv.Mat()
        cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR)
        return bgr
    } finally {
        rgba && rgba.delete()
    }
}

function evictScaledForPath(resolvedPath) {
    for (const [key, entry] of scaledTemplateCache.entries()) {
        if (entry.resolvedPath === resolvedPath) {
            entry.mat && entry.mat.delete()
            scaledTemplateCache.delete(key)
        }
    }
}

function evictBugForPath(resolvedPath) {
    for (const [key, entry] of bugTemplateCache.entries()) {
        if (entry.resolvedPath === resolvedPath) {
            entry.normal && entry.normal.delete()
            entry.flipped && entry.flipped.delete()
            bugTemplateCache.delete(key)
        }
    }
}

const getCachedRawTemplate = async (itemFilePath) => {
    const resolved = path.resolve(itemFilePath)
    const mtimeMs = fs.statSync(resolved).mtimeMs
    const cached = rawTemplateCache.get(resolved)
    if (cached && cached.mtimeMs === mtimeMs) {
        rawTemplateCache.delete(resolved)
        rawTemplateCache.set(resolved, cached)
        return cached
    }
    if (cached) {
        cached.mat && cached.mat.delete()
        rawTemplateCache.delete(resolved)
        evictScaledForPath(resolved)
    }

    const imageTemplate = await Jimp.read(resolved)
    const mat = jimpToBgrMat(imageTemplate)
    const luma = computeMatBgrLuma(mat)
    if (rawTemplateCache.size >= MAX_TEMPLATE_CACHE) {
        const oldestKey = rawTemplateCache.keys().next().value
        const oldest = rawTemplateCache.get(oldestKey)
        oldest && oldest.mat && oldest.mat.delete()
        rawTemplateCache.delete(oldestKey)
        evictScaledForPath(oldestKey)
    }
    const entry = { resolvedPath: resolved, mtimeMs, mat, luma }
    rawTemplateCache.set(resolved, entry)
    return entry
}

const getCachedScaledTemplate = async (itemFilePath, scale) => {
    const raw = await getCachedRawTemplate(itemFilePath)
    const clampedScale = Math.max(0.15, Math.min(4.0, Number(scale) || 1.0))
    const scaleMilli = Math.round(clampedScale * 1000)

    // Fast path: 1.0x (1280x720 / 1280x960) uses raw template directly with zero resize overhead
    if (Math.abs(scaleMilli - 1000) <= 5) {
        return { mat: raw.mat, luma: raw.luma, scale: 1.0 }
    }

    const cacheKey = `${raw.resolvedPath}|${scaleMilli}`
    const cached = scaledTemplateCache.get(cacheKey)
    if (cached && cached.mtimeMs === raw.mtimeMs) {
        scaledTemplateCache.delete(cacheKey)
        scaledTemplateCache.set(cacheKey, cached)
        return { mat: cached.mat, luma: cached.luma, scale: scaleMilli / 1000 }
    }
    if (cached) {
        cached.mat && cached.mat.delete()
        scaledTemplateCache.delete(cacheKey)
    }

    const tw = Math.max(4, Math.round(raw.mat.cols * clampedScale))
    const th = Math.max(4, Math.round(raw.mat.rows * clampedScale))
    const resized = new cv.Mat()
    const interp = clampedScale < 1.0 ? cv.INTER_AREA : cv.INTER_CUBIC
    cv.resize(raw.mat, resized, new cv.Size(tw, th), 0, 0, interp)
    const luma = computeMatBgrLuma(resized)

    if (scaledTemplateCache.size >= MAX_SCALED_CACHE) {
        const oldestKey = scaledTemplateCache.keys().next().value
        const oldest = scaledTemplateCache.get(oldestKey)
        oldest && oldest.mat && oldest.mat.delete()
        scaledTemplateCache.delete(oldestKey)
    }
    const entry = {
        resolvedPath: raw.resolvedPath,
        mtimeMs: raw.mtimeMs,
        scaleMilli,
        mat: resized,
        luma,
    }
    scaledTemplateCache.set(cacheKey, entry)
    return { mat: resized, luma, scale: scaleMilli / 1000 }
}

const getCachedBugTemplate = async (templatePath, normalizedBug, scale = 1.0) => {
    const resolved = path.resolve(templatePath)
    const mtimeMs = fs.statSync(resolved).mtimeMs
    const clampedScale = Math.max(0.2, Math.min(4.0, Number(scale) || 1.0))
    const scaleMilli = Math.round(clampedScale * 1000)
    const cacheKey = `${resolved}|${scaleMilli}`

    const cached = bugTemplateCache.get(cacheKey)
    if (cached && cached.mtimeMs === mtimeMs) {
        bugTemplateCache.delete(cacheKey)
        bugTemplateCache.set(cacheKey, cached)
        return cached
    }
    if (cached) {
        cached.normal && cached.normal.delete()
        cached.flipped && cached.flipped.delete()
        bugTemplateCache.delete(cacheKey)
    }

    const imageTemplate = await Jimp.read(resolved)
    let baseMat = null
    let hsvMat = null
    try {
        baseMat = jimpToBgrMat(imageTemplate)
        let normal
        if (Math.abs(scaleMilli - 1000) <= 5) {
            normal = baseMat
            baseMat = null
        } else {
            const tw = Math.max(4, Math.round(baseMat.cols * clampedScale))
            const th = Math.max(4, Math.round(baseMat.rows * clampedScale))
            normal = new cv.Mat()
            const interp = clampedScale < 1.0 ? cv.INTER_AREA : cv.INTER_CUBIC
            cv.resize(baseMat, normal, new cv.Size(tw, th), 0, 0, interp)
        }
        const flipped = new cv.Mat()
        cv.flip(normal, flipped, 1)
        hsvMat = new cv.Mat()
        cv.cvtColor(normal, hsvMat, cv.COLOR_BGR2HSV)
        const hsvMean = cv.mean(hsvMat)

        if (bugTemplateCache.size >= MAX_TEMPLATE_CACHE) {
            const oldestKey = bugTemplateCache.keys().next().value
            const oldest = bugTemplateCache.get(oldestKey)
            oldest && oldest.normal && oldest.normal.delete()
            oldest && oldest.flipped && oldest.flipped.delete()
            bugTemplateCache.delete(oldestKey)
        }
        const entry = {
            resolvedPath: resolved,
            name: normalizedBug,
            mtimeMs,
            scaleMilli,
            normal,
            flipped,
            hsvMean,
        }
        bugTemplateCache.set(cacheKey, entry)
        return entry
    } finally {
        baseMat && baseMat.delete()
        hsvMat && hsvMat.delete()
    }
}

const invalidateTemplateCache = (filePath = null) => {
    if (filePath) {
        const resolved = path.resolve(filePath)
        const targets = [resolved]
        if (path.dirname(resolved) === ITEM_DIR_ABS) {
            targets.push(path.join(ITEM_1000_DIR_ABS, path.basename(resolved)))
        }
        for (const targetPath of targets) {
            const t = rawTemplateCache.get(targetPath)
            if (t) {
                t.mat && t.mat.delete()
                rawTemplateCache.delete(targetPath)
            }
            evictScaledForPath(targetPath)
            evictBugForPath(targetPath)
        }
        return
    }
    for (const entry of rawTemplateCache.values()) {
        entry && entry.mat && entry.mat.delete()
    }
    rawTemplateCache.clear()
    for (const entry of scaledTemplateCache.values()) {
        entry && entry.mat && entry.mat.delete()
    }
    scaledTemplateCache.clear()
    for (const entry of bugTemplateCache.values()) {
        entry && entry.normal && entry.normal.delete()
        entry && entry.flipped && entry.flipped.delete()
    }
    bugTemplateCache.clear()
}

const getTemplateCacheStats = () => ({
    templates: rawTemplateCache.size,
    scaledTemplates: scaledTemplateCache.size,
    bugTemplates: bugTemplateCache.size,
    total: rawTemplateCache.size + bugTemplateCache.size,
    max: MAX_TEMPLATE_CACHE,
})

function buildScalesForKey(baseKey, geometry) {
    const dedup = (arr) => {
        const seen = new Set()
        const out = []
        for (const v of arr) {
            const m = Math.round(v * 1000)
            if (m >= 150 && m <= 4000 && !seen.has(m)) {
                seen.add(m)
                out.push(m / 1000)
            }
        }
        return out
    }

    if (LAUNCHER_KEYS.has(baseKey)) {
        const b = geometry.launcherScale
        return dedup([b, b * 0.85, b * 1.15, b * 0.72, b * 1.30, b * 0.58, geometry.renderScale, 1.0])
    }
    const base = geometry.renderScale
    if (SYSTEM_MULTI_SCALE_KEYS.has(baseKey)) {
        return dedup([base, base * 0.90, base * 1.10, base * 0.80, base * 1.22, 1.0])
    }
    return dedup([base, base * 0.92, base * 1.08])
}

function resolveEffectiveThreshold(baseKey, explicitRate) {
    if (explicitRate !== null && explicitRate !== undefined && !isNaN(Number(explicitRate))) {
        return Number(explicitRate)
    }
    const defaultRate = Number(P('image.defaultMatchRate')) || 0.85
    const cap = KEY_THRESHOLD_CAPS[baseKey]
    return cap !== undefined ? Math.min(defaultRate, cap) : defaultRate
}

function resolveSearchRect(geometry, findPosition) {
    if (!findPosition) {
        return {
            x: 0,
            y: 0,
            w: geometry.rawWidth,
            h: geometry.rawHeight,
        }
    }
    const anchor = getRoiAnchor(findPosition, geometry)
    if (!anchor) {
        return {
            x: 0,
            y: 0,
            w: geometry.rawWidth,
            h: geometry.rawHeight,
        }
    }
    const rect = geometry.resolveRegionToScreen(anchor)
    return {
        x: rect.left,
        y: rect.top,
        w: rect.width,
        h: rect.height,
    }
}

/**
 * Legacy-compatible helper: reads live screenshot and crops to ROI without distorting aspect ratio.
 */
const readAndResizeImage = async (data, findPosition = null) => {
    const imageSource = await Jimp.read(data)
    const geometry = createGeometry(imageSource.bitmap.width, imageSource.bitmap.height)
    const cropInfo = findPosition ? resolveSearchRect(geometry, findPosition) : null
    if (cropInfo) {
        imageSource.crop(cropInfo.x, cropInfo.y, cropInfo.w, cropInfo.h)
    }
    return [imageSource, geometry.isPortrait, geometry, cropInfo]
}

function passesLumaGuard(srcBgr, x, y, tw, th, tplLuma) {
    if (!(tplLuma > 35.0)) return true
    if (x < 0 || y < 0 || x + tw > srcBgr.cols || y + th > srcBgr.rows) return true
    let patch = null
    try {
        patch = srcBgr.roi(new cv.Rect(x, y, tw, th))
        const patchLuma = computeMatBgrLuma(patch)
        return patchLuma >= tplLuma * 0.48 && patchLuma <= tplLuma * 2.15
    } finally {
        patch && patch.delete()
    }
}

/**
 * Runs single-scale TM_CCOEFF_NORMED on BGR crop with contour peak extraction & luma guard.
 */
function matchSingleScale(srcBgr, templMat, tplLuma, thresholdVal, offsetX, offsetY, totalW, totalH, usedScale) {
    if (templMat.cols > srcBgr.cols || templMat.rows > srcBgr.rows) {
        return { bestScore: 0, matches: [] }
    }
    let processedImage = null
    let binaryMat = null
    let mask = null
    let contours = null
    let hierarchy = null
    try {
        processedImage = new cv.Mat()
        binaryMat = new cv.Mat()
        mask = new cv.Mat()
        contours = new cv.MatVector()
        hierarchy = new cv.Mat()

        cv.matchTemplate(srcBgr, templMat, processedImage, cv.TM_CCOEFF_NORMED, mask)
        const minMax = cv.minMaxLoc(processedImage)
        let bestScore = Number.isFinite(minMax.maxVal) ? minMax.maxVal : 0

        // Guard bestScore too when peak is dimmed behind a modal
        if (bestScore >= thresholdVal && minMax.maxLoc) {
            if (!passesLumaGuard(srcBgr, minMax.maxLoc.x, minMax.maxLoc.y, templMat.cols, templMat.rows, tplLuma)) {
                bestScore = 0
            }
        }

        cv.threshold(processedImage, binaryMat, thresholdVal, 1, cv.THRESH_BINARY)
        binaryMat.convertTo(binaryMat, cv.CV_8UC1)
        cv.findContours(binaryMat, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)

        const matches = []
        for (let i = 0; i < contours.size(); ++i) {
            const contourMat = contours.get(i)
            try {
                let minX = 0
                let minY = 0
                let maxX = 0
                let maxY = 0
                if (typeof cv.boundingRect === 'function') {
                    const rect = cv.boundingRect(contourMat)
                    minX = rect.x
                    minY = rect.y
                    maxX = rect.x + Math.max(0, rect.width - 1)
                    maxY = rect.y + Math.max(0, rect.height - 1)
                } else {
                    const pts = contourMat.data32S
                    minX = pts[0]
                    minY = pts[1]
                    maxX = pts[0]
                    maxY = pts[1]
                    for (let k = 2; k + 1 < pts.length; k += 2) {
                        if (pts[k] < minX) minX = pts[k]
                        if (pts[k] > maxX) maxX = pts[k]
                        if (pts[k + 1] < minY) minY = pts[k + 1]
                        if (pts[k + 1] > maxY) maxY = pts[k + 1]
                    }
                }

                const startX = Math.max(0, minX)
                const startY = Math.max(0, minY)
                const endX = Math.min(processedImage.cols - 1, maxX)
                const endY = Math.min(processedImage.rows - 1, maxY)

                let bestX = startX
                let bestY = startY
                let peakScore = -Infinity
                for (let ry = startY; ry <= endY; ry++) {
                    for (let rx = startX; rx <= endX; rx++) {
                        const val = processedImage.floatAt(ry, rx)
                        if (val > peakScore) {
                            peakScore = val
                            bestX = rx
                            bestY = ry
                        }
                    }
                }

                if (!Number.isFinite(peakScore) || peakScore < thresholdVal) continue
                if (!passesLumaGuard(srcBgr, bestX, bestY, templMat.cols, templMat.rows, tplLuma)) continue

                const absLeft = bestX + offsetX
                const absTop = bestY + offsetY
                const centerPxX = Math.floor(absLeft + templMat.cols / 2)
                const centerPxY = Math.floor(absTop + templMat.rows / 2)

                matches.push({
                    x: (centerPxX / totalW) * 100.0,
                    y: (centerPxY / totalH) * 100.0,
                    px: centerPxX,
                    py: centerPxY,
                    boxX: (absLeft / totalW) * 100.0,
                    boxY: (absTop / totalH) * 100.0,
                    boxW: (templMat.cols / totalW) * 100.0,
                    boxH: (templMat.rows / totalH) * 100.0,
                    imgW: totalW,
                    imgH: totalH,
                    score: peakScore,
                    usedScale,
                })
            } finally {
                contourMat && contourMat.delete()
            }
        }

        // Ascending score so matches[matches.length - 1] is always the highest-confidence hit
        matches.sort((a, b) => a.score - b.score)
        if (matches.length > 0 && matches[matches.length - 1].score > bestScore) {
            bestScore = matches[matches.length - 1].score
        }
        return { bestScore, matches }
    } finally {
        processedImage && processedImage.delete()
        binaryMat && binaryMat.delete()
        mask && mask.delete()
        contours && contours.delete()
        hierarchy && hierarchy.delete()
    }
}

function buildLegacy1000Scales(geometry) {
    const base = Math.max(0.15, Math.min(4.0, geometry.squareScale || geometry.rawWidth / 1000))
    const seen = new Set()
    const out = []
    for (const v of [base, base * 0.94, base * 1.06]) {
        const m = Math.round(v * 1000)
        if (m >= 150 && m <= 4000 && !seen.has(m)) {
            seen.add(m)
            out.push(m / 1000)
        }
    }
    return out.length > 0 ? out : [base]
}

async function runMultiScaleSearch(fullJimp, itemFilePath, findPosition, thresholdVal) {
    const imgW = fullJimp.bitmap.width
    const imgH = fullJimp.bitmap.height
    const geometry = createGeometry(imgW, imgH)
    const baseKey = getTemplateBaseKey(itemFilePath)
    const legacy1000Path = geometry.isSquare1to1 ? resolveLegacy1000TemplatePath(itemFilePath) : null

    // Build ordered (templatePath, scales, sourceLabel) attempts:
    // - On 1:1 (1000x1000): use exact native v4.0.1 template from item_1000/ at 1.0x (zero resize blur).
    //   For Launcher keys (game1/dang-nhap/game), try both new Launcher (item/) and legacy 1000x1000 (item_1000/).
    const attempts = []
    if (geometry.isSquare1to1 && legacy1000Path) {
        if (LAUNCHER_KEYS.has(baseKey)) {
            attempts.push({ path: itemFilePath, scales: buildScalesForKey(baseKey, geometry), source: 'item' })
            attempts.push({ path: legacy1000Path, scales: buildLegacy1000Scales(geometry), source: 'item_1000' })
        } else {
            attempts.push({ path: legacy1000Path, scales: buildLegacy1000Scales(geometry), source: 'item_1000' })
            if (SYSTEM_MULTI_SCALE_KEYS.has(baseKey)) {
                attempts.push({ path: itemFilePath, scales: [1.0, geometry.renderScale], source: 'item' })
            }
        }
    } else {
        attempts.push({ path: itemFilePath, scales: buildScalesForKey(baseKey, geometry), source: 'item' })
    }

    const searchInRect = async (rect) => {
        const cropImg =
            rect.x === 0 && rect.y === 0 && rect.w === imgW && rect.h === imgH
                ? fullJimp
                : fullJimp.clone().crop(rect.x, rect.y, rect.w, rect.h)

        let srcBgr = null
        try {
            srcBgr = jimpToBgrMat(cropImg)
            let bestOverallScore = 0
            let bestScale = attempts[0].scales[0] || 1.0
            let bestSource = attempts[0].source

            for (const attempt of attempts) {
                for (const sc of attempt.scales) {
                    const { mat: templMat, luma: tplLuma, scale: actualScale } = await getCachedScaledTemplate(attempt.path, sc)
                    const { bestScore, matches } = matchSingleScale(
                        srcBgr,
                        templMat,
                        tplLuma,
                        thresholdVal,
                        rect.x,
                        rect.y,
                        imgW,
                        imgH,
                        actualScale
                    )
                    if (bestScore > bestOverallScore) {
                        bestOverallScore = bestScore
                        bestScale = actualScale
                        bestSource = attempt.source
                    }
                    if (matches.length > 0) {
                        return {
                            bestScore: matches[matches.length - 1].score,
                            usedScale: actualScale,
                            templateSource: attempt.source,
                            matches,
                            geometry,
                        }
                    }
                }
            }
            return {
                bestScore: bestOverallScore,
                usedScale: bestScale,
                templateSource: bestSource,
                matches: [],
                geometry,
            }
        } finally {
            srcBgr && srcBgr.delete()
        }
    }

    const primaryRect = resolveSearchRect(geometry, findPosition)
    let outcome = await searchInRect(primaryRect)

    // Full-screen fallback for critical system/launcher icons when ROI missed
    const isSubRect = primaryRect.x > 0 || primaryRect.y > 0 || primaryRect.w < imgW || primaryRect.h < imgH
    if (outcome.matches.length === 0 && isSubRect && FULLSCREEN_FALLBACK_KEYS.has(baseKey)) {
        const fullOutcome = await searchInRect({ x: 0, y: 0, w: imgW, h: imgH })
        if (fullOutcome.matches.length > 0 || fullOutcome.bestScore > outcome.bestScore) {
            outcome = fullOutcome
        }
    }

    return outcome
}

async function findCoordinates(data, itemFilePath, findPosition = null, rate = null) {
    try {
        const baseKey = getTemplateBaseKey(itemFilePath)
        const thresholdVal = resolveEffectiveThreshold(baseKey, rate)
        const fullJimp = await Jimp.read(data)
        const outcome = await runMultiScaleSearch(fullJimp, itemFilePath, findPosition, thresholdVal)
        return outcome.matches.map((m) => ({
            x: m.x,
            y: m.y,
            px: m.px,
            py: m.py,
            imgW: m.imgW,
            imgH: m.imgH,
            score: m.score,
            usedScale: m.usedScale,
        }))
    } catch (err) {
        logErrMsg(cvTranslateError(cv, err))
        return []
    }
}

function circularHsvDiff(bgrPatch, meanHsvTpl) {
    let hsv = null
    try {
        hsv = new cv.Mat()
        cv.cvtColor(bgrPatch, hsv, cv.COLOR_BGR2HSV)
        const meanA = cv.mean(hsv)
        let hDiff = Math.abs(meanA[0] - meanHsvTpl[0])
        if (hDiff > 90.0) hDiff = 180.0 - hDiff
        const sDiff = Math.abs(meanA[1] - meanHsvTpl[1])
        const vDiff = Math.abs(meanA[2] - meanHsvTpl[2])
        return ((hDiff / 90.0) + (sDiff / 255.0) + (vDiff / 255.0)) * (100.0 / 3.0)
    } finally {
        hsv && hsv.delete()
    }
}

async function detectBugInROIs(data1, data2, rois, bugType, floorIndex = 0) {
    const mats = []
    const templates = []
    try {
        let screenshots = []
        let actualRois = rois
        let actualBugType = bugType

        if (Array.isArray(data1)) {
            screenshots = data1
            actualRois = data2
            actualBugType = rois
        } else {
            screenshots = [data1]
        }

        if (!screenshots.length || !Array.isArray(actualRois) || !actualRois.length) {
            return []
        }

        const jimpImages = await Promise.all(screenshots.map((s) => Jimp.read(s)))
        const imgW = jimpImages[0].bitmap.width
        const imgH = jimpImages[0].bitmap.height
        const geometry = createGeometry(imgW, imgH)

        for (const img of jimpImages) {
            mats.push(jimpToBgrMat(img))
        }

        const bugTypes = Array.isArray(actualBugType) ? actualBugType : [actualBugType]

        for (const type of bugTypes) {
            let normalizedBug = type
            if (type === 'ong') normalizedBug = 'ong-vang'
            if (type === 'buom') normalizedBug = 'buom-hong'
            if (type === 'chuonchuon') normalizedBug = 'chuon-chuon'

            const baseTemplatePath = path.resolve(__dirname, `../games/sky-garden/item/${normalizedBug}-head.png`)
            const legacyBugPath = geometry.isSquare1to1 ? resolveLegacy1000TemplatePath(baseTemplatePath) : null
            if (legacyBugPath) {
                const cachedTpl = await getCachedBugTemplate(legacyBugPath, normalizedBug, geometry.squareScale || 1.0)
                templates.push(cachedTpl)
            } else if (fs.existsSync(baseTemplatePath)) {
                const cachedTpl = await getCachedBugTemplate(baseTemplatePath, normalizedBug, geometry.renderScale)
                templates.push(cachedTpl)
            }
        }

        if (templates.length === 0) {
            console.error('Không tìm thấy template ảnh cho các loại bọ:', bugTypes)
            return []
        }

        const matchThreshold = Number(P('bug.matchThreshold')) || 0.6
        const roiResults = []

        for (let i = 0; i < actualRois.length; i++) {
            const roi = actualRois[i]
            let bestMaxVal = 0
            let matchCount = 0
            let matchedBugName = ''

            for (let s = 0; s < mats.length; s++) {
                const frame = mats[s]
                const rx = Math.max(0, Math.min(frame.cols - 1, Math.round(roi.x)))
                const ry = Math.max(0, Math.min(frame.rows - 1, Math.round(roi.y)))
                const rw = Math.max(1, Math.min(frame.cols - rx, Math.round(roi.w)))
                const rh = Math.max(1, Math.min(frame.rows - ry, Math.round(roi.h)))

                let crop = null
                try {
                    crop = frame.roi(new cv.Rect(rx, ry, rw, rh))
                    let foundBug = false

                    for (const tpl of templates) {
                        if (crop.cols < tpl.normal.cols || crop.rows < tpl.normal.rows) continue
                        let matchResult = null
                        try {
                            matchResult = new cv.Mat()
                            for (let pass = 0; pass < 2; pass++) {
                                const tmpl = pass === 0 ? tpl.normal : tpl.flipped
                                cv.matchTemplate(crop, tmpl, matchResult, cv.TM_CCOEFF_NORMED)
                                const minMax = cv.minMaxLoc(matchResult)
                                const val = minMax.maxVal
                                if (Number.isFinite(val) && val > bestMaxVal) {
                                    bestMaxVal = val
                                    matchedBugName = tpl.name
                                }
                                if (Number.isFinite(val) && val >= matchThreshold) {
                                    let hsvOk = true
                                    if (!geometry.isSquare1to1) {
                                        let hitPatch = null
                                        try {
                                            if (minMax.maxLoc && minMax.maxLoc.x + tmpl.cols <= crop.cols && minMax.maxLoc.y + tmpl.rows <= crop.rows) {
                                                hitPatch = crop.roi(new cv.Rect(minMax.maxLoc.x, minMax.maxLoc.y, tmpl.cols, tmpl.rows))
                                                hsvOk = circularHsvDiff(hitPatch, tpl.hsvMean) <= 26.0
                                            }
                                        } finally {
                                            hitPatch && hitPatch.delete()
                                        }
                                    }
                                    if (hsvOk) {
                                        foundBug = true
                                        break
                                    }
                                }
                            }
                        } finally {
                            matchResult && matchResult.delete()
                        }
                    }

                    if (foundBug) {
                        matchCount++
                    }
                } finally {
                    crop && crop.delete()
                }
            }

            roiResults.push({
                roi,
                index: (i % 6) + 1,
                matchCount,
                bestMaxVal,
                matchedBugName,
            })
        }

        const result = []
        for (let i = 0; i < roiResults.length; i++) {
            const current = roiResults[i]
            const potIndex = i % 6

            let bestFoundBug = false
            const threshold = mats.length >= 3 ? 3 : 1

            if (current.matchCount >= threshold) {
                bestFoundBug = true
            } else if (mats.length >= 3 && current.matchCount === 2) {
                let leftNeighborOk = true
                let rightNeighborOk = true
                if (potIndex > 0 && roiResults[i - 1].matchCount >= 2) {
                    leftNeighborOk = false
                }
                if (potIndex < 5 && i + 1 < roiResults.length && roiResults[i + 1].matchCount >= 2) {
                    rightNeighborOk = false
                }
                if (leftNeighborOk && rightNeighborOk) {
                    bestFoundBug = true
                }
            }

            console.log(
                `[Bắt bọ Debug] Tầng ${(current.roi.floorIndex || 0) + 1} - Chậu ${current.index} (${current.matchedBugName || 'none'}): Số lần khớp = ${current.matchCount}/${mats.length}, Độ khớp lớn nhất = ${current.bestMaxVal.toFixed(3)}${bestFoundBug && current.matchCount === 2 ? ' (Chấp nhận vì 2 chậu bên cạnh < 2)' : ''}`
            )

            if (bestFoundBug) {
                console.log(
                    `[Bắt bọ] Tầng ${(current.roi.floorIndex || 0) + 1} - Chậu ${current.index} XÁC NHẬN KHỚP! Khớp ${current.matchCount}/${mats.length} ảnh. Độ khớp lớn nhất: ${current.bestMaxVal.toFixed(3)}`
                )
                result.push({
                    index: current.index,
                    roi: current.roi,
                    pixelCount: 1,
                    bugKey: current.matchedBugName,
                })
            }
        }

        return result
    } catch (err) {
        logErrMsg(cvTranslateError(cv, err))
        return []
    } finally {
        mats.forEach((mat) => mat && mat.delete())
    }
}

async function testMatchCoordinates(screenBuffer, itemFilePath, findPosition = null, rate = null) {
    const baseKey = getTemplateBaseKey(itemFilePath)
    const thresholdVal = resolveEffectiveThreshold(baseKey, rate)
    try {
        const fullJimp = await Jimp.read(screenBuffer)
        const outcome = await runMultiScaleSearch(fullJimp, itemFilePath, findPosition, thresholdVal)
        const g = outcome.geometry
        return {
            bestScore: Math.round(outcome.bestScore * 1000) / 1000,
            threshold: thresholdVal,
            usedScale: Math.round(outcome.usedScale * 1000) / 1000,
            renderScale: Math.round(g.renderScale * 1000) / 1000,
            mode: g.isSquare1to1 ? '1000x1000 (1:1)' : 'Gate 0 Multi-Res',
            templateSource: outcome.templateSource || 'item',
            resolution: `${g.rawWidth}x${g.rawHeight}`,
            designSize: `${g.designWidth}x${g.designHeight}`,
            matches: outcome.matches.map((m) => ({
                x: m.boxX,
                y: m.boxY,
                w: m.boxW,
                h: m.boxH,
                centerX: m.x,
                centerY: m.y,
                score: Math.round(m.score * 1000) / 1000,
                usedScale: Math.round(m.usedScale * 1000) / 1000,
            })),
        }
    } catch (err) {
        logErrMsg(cvTranslateError(cv, err))
        return {
            bestScore: 0,
            threshold: thresholdVal,
            matches: [],
            error: cvTranslateError(cv, err),
        }
    }
}

module.exports = {
    findCoordinates,
    readAndResizeImage,
    detectBugInROIs,
    testMatchCoordinates,
    invalidateTemplateCache,
    getTemplateCacheStats,
    LAUNCHER_KEYS,
}
