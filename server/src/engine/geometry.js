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
    const renderScale = Math.min(landscapeW / DESIGN_WIDTH, landscapeH / DESIGN_HEIGHT)
    const designWidth = Math.max(1, Math.round(landscapeW / renderScale))
    const designHeight = Math.max(1, Math.round(landscapeH / renderScale))

    // 16:9, 20:9, and 4:3 operate on 2 full floors per screen; taller designs like 1:1 (1000x1000 -> 1280x1280) show 4 floors.
    const operationalVisibleFloors = designHeight >= 1150 ? 4 : 2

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

function createFloorEngine(geometry, overrides = {}) {
    const cal = { ...DEFAULT_FLOOR_CALIBRATION, ...overrides }
    const step = Number(cal.floorStepDesignPx) || DEFAULT_FLOOR_CALIBRATION.floorStepDesignPx

    function resolveRow(rowIndex) {
        const idx = clamp(Math.round(Number(rowIndex) || 0), 0, 3)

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
