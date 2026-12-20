const DESIGN_WIDTH = 1280
const DESIGN_HEIGHT = 600
const PORTRAIT_REF_WIDTH = 720

const AnchorMode = {
    FIXED_CENTER: 'FIXED_CENTER',
    BOTTOM_CENTER: 'BOTTOM_CENTER',
    STICKY_TL: 'STICKY_TL',
    STICKY_TR: 'STICKY_TR',
    STICKY_BL: 'STICKY_BL',
    STICKY_BR: 'STICKY_BR',
    DYNAMIC_PERCENT: 'DYNAMIC_PERCENT',
}

const DEFAULT_FLOOR_CALIBRATION = {
    potOffsetsFromCenterX: [-135, -41, 53, 147, 241, 335],
    potFromBottomY: 84,
    potWidth: 80,
    potHeight: 68,
    machineOffsetFromCenterX: -310,
    machineFromBottomY: 120,
    machineWidth: 140,
    machineHeight: 140,
    machineInfoOffsetFromCenterX: -430,
    machineInfoFromBottomY: 182,
    machineInfoSize: 44,
    floorStepDesignPx: 282,
    swipeStartOffsetX: 505,
    swipeStartFromBottomY: 360,
    bugRoiWidth: 90,
    bugRoiHeight: 96,
    bugRoiAbovePotOffsetY: 74,
}

function clamp(val, minVal, maxVal) {
    return Math.max(minVal, Math.min(maxVal, val))
}

function makeRect(left, top, right, bottom) {
    const l = Math.round(left)
    const t = Math.round(top)
    const r = Math.max(l + 1, Math.round(right))
    const b = Math.max(t + 1, Math.round(bottom))
    const width = r - l
    const height = b - t
    return {
        left: l,
        top: t,
        right: r,
        bottom: b,
        x: l,
        y: t,
        w: width,
        h: height,
        width,
        height,
        centerX: l + Math.floor(width / 2),
        centerY: t + Math.floor(height / 2),
    }
}

function resolveRegionInSpace(region, spaceW, spaceH) {
    const mode = region.mode || AnchorMode.DYNAMIC_PERCENT
    const rx = Number(region.x) || 0
    const ry = Number(region.y) || 0
    const rw = Number(region.w) || 1
    const rh = Number(region.h) || 1
    const cx = spaceW / 2
    const cy = spaceH / 2

    let left
    if (mode === AnchorMode.FIXED_CENTER || mode === AnchorMode.BOTTOM_CENTER) {
        left = cx + rx
    } else if (mode === AnchorMode.STICKY_TL || mode === AnchorMode.STICKY_BL) {
        left = rx
    } else if (mode === AnchorMode.STICKY_TR || mode === AnchorMode.STICKY_BR) {
        left = spaceW - rx - rw
    } else {
        left = spaceW * (rx / 100)
    }

    let top
    if (mode === AnchorMode.FIXED_CENTER) {
        top = cy + ry
    } else if (mode === AnchorMode.STICKY_TL || mode === AnchorMode.STICKY_TR) {
        top = ry
    } else if (
        mode === AnchorMode.STICKY_BL ||
        mode === AnchorMode.STICKY_BR ||
        mode === AnchorMode.BOTTOM_CENTER
    ) {
        top = spaceH - ry - rh
    } else {
        top = spaceH * (ry / 100)
    }

    const width = mode === AnchorMode.DYNAMIC_PERCENT ? spaceW * (rw / 100) : rw
    const height = mode === AnchorMode.DYNAMIC_PERCENT ? spaceH * (rh / 100) : rh

    const clampedLeft = clamp(Math.round(left), 0, Math.max(0, spaceW - 1))
    const clampedTop = clamp(Math.round(top), 0, Math.max(0, spaceH - 1))
    const clampedRight = clamp(Math.round(left + width), clampedLeft + 1, spaceW)
    const clampedBottom = clamp(Math.round(top + height), clampedTop + 1, spaceH)

    return makeRect(clampedLeft, clampedTop, clampedRight, clampedBottom)
}

/**
 * Gate 0 Cocos2d-JS screen geometry model for vn.kvtm.js.
 * Uniform scaling law: renderScale = min(W / 1280, H / 600).
 */
function createGeometry(displayWidth, displayHeight) {
    const rawWidth = Math.max(1, Math.round(Number(displayWidth) || DESIGN_WIDTH))
    const rawHeight = Math.max(1, Math.round(Number(displayHeight) || 720))
    const isPortrait = rawHeight > rawWidth

    const landscapeW = Math.max(rawWidth, rawHeight)
    const landscapeH = Math.min(rawWidth, rawHeight)
    const aspectRatio = landscapeW / Math.max(1, landscapeH)
    const isSquare1to1 = landscapeW >= 400 && Math.abs(aspectRatio - 1) < 0.05
    const squareScale = rawWidth / 1000
    const renderScale = Math.min(landscapeW / DESIGN_WIDTH, landscapeH / DESIGN_HEIGHT)
    const designWidth = Math.max(1, Math.round(landscapeW / renderScale))
    const designHeight = Math.max(1, Math.round(landscapeH / renderScale))

    // Both 16:9, 20:9 and 4:3 operate safely on 2 full floors per screen; legacy 1:1 (1000x1000) shows 4 floors.
    const operationalVisibleFloors = isSquare1to1 || designHeight >= 1150 ? 4 : 2

    const shortEdge = Math.min(rawWidth, rawHeight)
    const launcherScale = shortEdge / PORTRAIT_REF_WIDTH

    function designToScreen(dx, dy) {
        const sx = clamp(Math.round(dx * renderScale), 0, rawWidth - 1)
        const sy = clamp(Math.round(dy * renderScale), 0, rawHeight - 1)
        return {
            x: sx,
            y: sy,
            xPct: (sx / rawWidth) * 100,
            yPct: (sy / rawHeight) * 100,
        }
    }

    function screenToDesign(sx, sy) {
        return {
            x: Math.round(sx / renderScale),
            y: Math.round(sy / renderScale),
        }
    }

    function resolveRegionToDesign(region) {
        if (!region) {
            return makeRect(0, 0, designWidth, designHeight)
        }
        return resolveRegionInSpace(region, designWidth, designHeight)
    }

    function resolveRegionToScreen(region) {
        if (!region) {
            return makeRect(0, 0, rawWidth, rawHeight)
        }
        // DYNAMIC_PERCENT always resolves directly against live raw orientation (supports Portrait & Landscape).
        if (region.mode === AnchorMode.DYNAMIC_PERCENT) {
            return resolveRegionInSpace(region, rawWidth, rawHeight)
        }
        // Portrait screens (e.g. ZingPlay Launcher) use shortEdge scale or raw dimensions cleanly.
        if (isPortrait) {
            const pScale = renderScale
            const pDesignW = Math.max(1, Math.round(rawWidth / pScale))
            const pDesignH = Math.max(1, Math.round(rawHeight / pScale))
            const dRect = resolveRegionInSpace(region, pDesignW, pDesignH)
            return makeRect(
                clamp(Math.round(dRect.left * pScale), 0, rawWidth - 1),
                clamp(Math.round(dRect.top * pScale), 0, rawHeight - 1),
                clamp(Math.round(dRect.right * pScale), 1, rawWidth),
                clamp(Math.round(dRect.bottom * pScale), 1, rawHeight)
            )
        }
        const dRect = resolveRegionInSpace(region, designWidth, designHeight)
        const left = clamp(Math.round(dRect.left * renderScale), 0, rawWidth - 1)
        const top = clamp(Math.round(dRect.top * renderScale), 0, rawHeight - 1)
        const right = clamp(Math.round(dRect.right * renderScale), left + 1, rawWidth)
        const bottom = clamp(Math.round(dRect.bottom * renderScale), top + 1, rawHeight)
        return makeRect(left, top, right, bottom)
    }

    function resolvePointToScreen(region) {
        const rect = resolveRegionToScreen(region)
        return {
            x: rect.centerX,
            y: rect.centerY,
            xPct: (rect.centerX / rawWidth) * 100,
            yPct: (rect.centerY / rawHeight) * 100,
        }
    }

    return {
        rawWidth,
        rawHeight,
        isPortrait,
        isSquare1to1,
        squareScale,
        renderScale,
        launcherScale,
        designWidth,
        designHeight,
        operationalVisibleFloors,
        aspectLabel: formatAspectLabel(rawWidth, rawHeight),
        designToScreen,
        screenToDesign,
        resolveRegionToDesign,
        resolveRegionToScreen,
        resolvePointToScreen,
    }
}

function formatAspectLabel(w, h) {
    if (!w || !h) return 'unknown'
    const ratio = Math.max(w, h) / Math.min(w, h)
    if (Math.abs(ratio - 1) < 0.05) return '1:1'
    if (Math.abs(ratio - 4 / 3) < 0.08) return '4:3'
    if (Math.abs(ratio - 16 / 10) < 0.06) return '16:10'
    if (Math.abs(ratio - 16 / 9) < 0.08) return '16:9'
    if (Math.abs(ratio - 20 / 9) < 0.15) return '20:9'
    return `${ratio.toFixed(2)}:1`
}

const LEGACY_1000_POT_X_PCT = [39.0, 46.5, 55.6, 61.6, 69.4, 76.6]
const LEGACY_1000_ROW_Y_PCT = [94.8, 72.0, 50.1, 28.7]
const LEGACY_1000_MACHINE_Y_PCT = [93.6, 67.3, 45.3, 23.3]
const LEGACY_1000_MACHINE_INFO_Y_PCT = [86.0, 65.0, 43.0, 21.0]
const LEGACY_1000_BUG_ROIS = [
    { x: 335, y: 841, w: 104, h: 70 },
    { x: 413, y: 839, w: 98, h: 80 },
    { x: 494, y: 842, w: 97, h: 76 },
    { x: 564, y: 838, w: 98, h: 76 },
    { x: 640, y: 838, w: 94, h: 82 },
    { x: 712, y: 834, w: 106, h: 82 },
]

function createFloorEngine(geometry, overrides = {}) {
    const cal = { ...DEFAULT_FLOOR_CALIBRATION, ...overrides }
    const step = Number(cal.floorStepDesignPx) || DEFAULT_FLOOR_CALIBRATION.floorStepDesignPx

    function makeLegacyPctPoint(xPct, yPct) {
        const px = clamp(Math.round((geometry.rawWidth * xPct) / 100), 0, geometry.rawWidth - 1)
        const py = clamp(Math.round((geometry.rawHeight * yPct) / 100), 0, geometry.rawHeight - 1)
        return {
            x: px,
            y: py,
            xPct: (px / geometry.rawWidth) * 100,
            yPct: (py / geometry.rawHeight) * 100,
        }
    }

    function resolveRow(rowIndex) {
        const idx = clamp(Math.round(Number(rowIndex) || 0), 0, 3)

        // Native 1:1 (1000x1000) compatibility: preserve exact v4.0.1 coordinates with zero drift
        if (geometry.isSquare1to1) {
            const sc = geometry.squareScale || geometry.rawWidth / 1000
            const potW = Math.round(64 * sc)
            const potH = Math.round(54 * sc)
            const yPct = LEGACY_1000_ROW_Y_PCT[idx]
            const potCenters = LEGACY_1000_POT_X_PCT.map((xPct) => makeLegacyPctPoint(xPct, yPct))
            const potRects = potCenters.map((c) =>
                makeRect(
                    clamp(c.x - Math.floor(potW / 2), 0, geometry.rawWidth - 1),
                    clamp(c.y - Math.floor(potH / 2), 0, geometry.rawHeight - 1),
                    clamp(c.x + Math.ceil(potW / 2), 1, geometry.rawWidth),
                    clamp(c.y + Math.ceil(potH / 2), 1, geometry.rawHeight)
                )
            )
            const machineCenter = makeLegacyPctPoint(26.3, LEGACY_1000_MACHINE_Y_PCT[idx])
            const mHalf = Math.round(55 * sc)
            const machineRect = makeRect(
                clamp(machineCenter.x - mHalf, 0, geometry.rawWidth - 1),
                clamp(machineCenter.y - mHalf, 0, geometry.rawHeight - 1),
                clamp(machineCenter.x + mHalf, 1, geometry.rawWidth),
                clamp(machineCenter.y + mHalf, 1, geometry.rawHeight)
            )
            const machineInfoCenter = makeLegacyPctPoint(16.0, LEGACY_1000_MACHINE_INFO_Y_PCT[idx])
            const iHalf = Math.round(18 * sc)
            const machineInfoRect = makeRect(
                clamp(machineInfoCenter.x - iHalf, 0, geometry.rawWidth - 1),
                clamp(machineInfoCenter.y - iHalf, 0, geometry.rawHeight - 1),
                clamp(machineInfoCenter.x + iHalf, 1, geometry.rawWidth),
                clamp(machineInfoCenter.y + iHalf, 1, geometry.rawHeight)
            )
            const openerPot = idx === 0 ? makeLegacyPctPoint(36.8, 91.3) : potCenters[0]
            return {
                rowIndex: idx,
                potRects,
                potCenters,
                openerPot,
                machineRect,
                machineCenter,
                machineInfoRect,
                machineInfoCenter,
            }
        }

        const potY = cal.potFromBottomY + idx * step
        const machineY = cal.machineFromBottomY + idx * step

        const potRects = cal.potOffsetsFromCenterX.map((xCenter) =>
            geometry.resolveRegionToScreen({
                mode: AnchorMode.BOTTOM_CENTER,
                x: xCenter - cal.potWidth / 2,
                y: potY - cal.potHeight / 2,
                w: cal.potWidth,
                h: cal.potHeight,
            })
        )
        const potCenters = potRects.map((r) => ({
            x: r.centerX,
            y: r.centerY,
            xPct: (r.centerX / geometry.rawWidth) * 100,
            yPct: (r.centerY / geometry.rawHeight) * 100,
        }))

        const machineRect = geometry.resolveRegionToScreen({
            mode: AnchorMode.BOTTOM_CENTER,
            x: cal.machineOffsetFromCenterX - cal.machineWidth / 2,
            y: machineY - cal.machineHeight / 2,
            w: cal.machineWidth,
            h: cal.machineHeight,
        })
        const machineCenter = {
            x: machineRect.centerX,
            y: machineRect.centerY,
            xPct: (machineRect.centerX / geometry.rawWidth) * 100,
            yPct: (machineRect.centerY / geometry.rawHeight) * 100,
        }

        const machineInfoY = cal.machineInfoFromBottomY + idx * step
        const machineInfoRect = geometry.resolveRegionToScreen({
            mode: AnchorMode.BOTTOM_CENTER,
            x: cal.machineInfoOffsetFromCenterX - cal.machineInfoSize / 2,
            y: machineInfoY - cal.machineInfoSize / 2,
            w: cal.machineInfoSize,
            h: cal.machineInfoSize,
        })
        const machineInfoCenter = {
            x: machineInfoRect.centerX,
            y: machineInfoRect.centerY,
            xPct: (machineInfoRect.centerX / geometry.rawWidth) * 100,
            yPct: (machineInfoRect.centerY / geometry.rawHeight) * 100,
        }

        return {
            rowIndex: idx,
            potRects,
            potCenters,
            openerPot: potCenters[0],
            machineRect,
            machineCenter,
            machineInfoRect,
            machineInfoCenter,
        }
    }

    function resolveBugROIsForRow(rowIndex, absoluteFloorIndex, bugStepDesignPx = null) {
        const idx = clamp(Math.round(Number(rowIndex) || 0), 0, 3)

        if (geometry.isSquare1to1) {
            const sc = geometry.squareScale || geometry.rawWidth / 1000
            const rowStep1000 = Number(bugStepDesignPx) > 0 ? Number(bugStepDesignPx) : 220
            return LEGACY_1000_BUG_ROIS.map((base, potIdx) => {
                const rawY = base.y - idx * rowStep1000
                const rx = clamp(Math.round(base.x * sc), 0, geometry.rawWidth - 1)
                const ry = clamp(Math.round(rawY * sc), 0, geometry.rawHeight - 1)
                const rw = clamp(Math.round(base.w * sc), 1, geometry.rawWidth - rx)
                const rh = clamp(Math.round(base.h * sc), 1, geometry.rawHeight - ry)
                return {
                    x: rx,
                    y: ry,
                    w: rw,
                    h: rh,
                    potIndex: potIdx,
                    rowIndex: idx,
                    floorIndex: absoluteFloorIndex,
                }
            })
        }

        const effectiveStep = Number(bugStepDesignPx) > 0 ? Number(bugStepDesignPx) : step
        const bugCenterFromBottomY = cal.potFromBottomY + cal.bugRoiAbovePotOffsetY + idx * effectiveStep

        return cal.potOffsetsFromCenterX.map((xCenter, potIdx) => {
            const rect = geometry.resolveRegionToScreen({
                mode: AnchorMode.BOTTOM_CENTER,
                x: xCenter - cal.bugRoiWidth / 2,
                y: bugCenterFromBottomY - cal.bugRoiHeight / 2,
                w: cal.bugRoiWidth,
                h: cal.bugRoiHeight,
            })
            return {
                x: rect.left,
                y: rect.top,
                w: rect.width,
                h: rect.height,
                potIndex: potIdx,
                rowIndex: idx,
                floorIndex: absoluteFloorIndex,
            }
        })
    }

    function buildScrollVector(direction, floors = 1, options = {}) {
        const count = Math.max(1, Math.round(Number(floors) || 1))
        const distDesign = (Number(options.stepDesignPx) || step) * count
        const baseSwipeMs = Number(options.swipeDurationMs) || 300
        const brakeHoldMs = Number(options.brakeHoldMs ?? 50)
        const startDx = clamp(Math.round(geometry.designWidth / 2 + cal.swipeStartOffsetX), 24, geometry.designWidth - 24)
        const margin = 36
        const maxDist = Math.max(40, geometry.designHeight - margin * 2)
        const clampedDist = Math.min(distDesign, maxDist)

        let startDy
        let endDy
        if (direction === 'up') {
            // Go UP a floor = drag finger DOWN
            if (count >= 2) {
                startDy = Math.round((geometry.designHeight - clampedDist) / 2)
            } else {
                startDy = clamp(Math.round(geometry.designHeight - cal.swipeStartFromBottomY - clampedDist / 2), margin, geometry.designHeight - margin - clampedDist)
            }
            startDy = clamp(startDy, margin, Math.max(margin, geometry.designHeight - margin - clampedDist))
            endDy = clamp(startDy + clampedDist, margin, geometry.designHeight - margin)
        } else {
            // Go DOWN a floor = drag finger UP
            if (count >= 2) {
                startDy = Math.round((geometry.designHeight + clampedDist) / 2)
            } else {
                startDy = clamp(Math.round(geometry.designHeight - 120), margin + clampedDist, geometry.designHeight - margin)
            }
            startDy = clamp(startDy, Math.min(geometry.designHeight - margin, margin + clampedDist), geometry.designHeight - margin)
            endDy = clamp(startDy - clampedDist, margin, geometry.designHeight - margin)
        }

        const durationMs = count >= 2 ? Math.min(1400, Math.round(baseSwipeMs * 1.35)) : baseSwipeMs
        return {
            start: geometry.designToScreen(startDx, startDy),
            end: geometry.designToScreen(startDx, endDy),
            durationMs,
            brakeHoldMs,
            floors: count,
        }
    }

    return {
        calibration: cal,
        resolveRow,
        resolveBugROIsForRow,
        buildScrollVector,
    }
}

module.exports = {
    DESIGN_WIDTH,
    DESIGN_HEIGHT,
    PORTRAIT_REF_WIDTH,
    AnchorMode,
    DEFAULT_FLOOR_CALIBRATION,
    createGeometry,
    createFloorEngine,
    resolveRegionInSpace,
    formatAspectLabel,
}
