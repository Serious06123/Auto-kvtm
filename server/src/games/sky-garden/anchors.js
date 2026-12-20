const { AnchorMode } = require('../../engine/geometry')

/**
 * Gate 0 verified UI anchors & search ROIs for Khu Vuon Tren May (vn.kvtm.js).
 * All coordinates are in 1.0x design pixels (1280x600 base) unless mode === DYNAMIC_PERCENT.
 * Verified on live 1280x720 (16:9), 1920x1080 (16:9), 2400x1080 (20:9), and 1000x1000 (1:1).
 */
const ROI_ANCHORS = {
    // 4 quadrants & 4 halves (screen-percentage based: works for Portrait & Landscape)
    '1': { mode: AnchorMode.DYNAMIC_PERCENT, x: 0, y: 0, w: 50, h: 50 },
    '2': { mode: AnchorMode.DYNAMIC_PERCENT, x: 50, y: 0, w: 50, h: 50 },
    '3': { mode: AnchorMode.DYNAMIC_PERCENT, x: 0, y: 50, w: 50, h: 50 },
    '4': { mode: AnchorMode.DYNAMIC_PERCENT, x: 50, y: 50, w: 50, h: 50 },
    '12': { mode: AnchorMode.DYNAMIC_PERCENT, x: 0, y: 0, w: 100, h: 50 },
    '34': { mode: AnchorMode.DYNAMIC_PERCENT, x: 0, y: 50, w: 100, h: 50 },
    '13': { mode: AnchorMode.DYNAMIC_PERCENT, x: 0, y: 0, w: 50, h: 100 },
    '24': { mode: AnchorMode.DYNAMIC_PERCENT, x: 50, y: 0, w: 50, h: 100 },

    // Garden planting & harvesting trays (bottom-left relative to center bottom)
    caytrong: { mode: AnchorMode.BOTTOM_CENTER, x: -460, y: 70, w: 420, h: 260 },
    thuhoach: { mode: AnchorMode.BOTTOM_CENTER, x: -460, y: 40, w: 560, h: 340 },

    // Roadside stall (Quầy bán hàng) & item picker (Bán đồ)
    bando: { mode: AnchorMode.FIXED_CENTER, x: -630, y: -250, w: 565, h: 565 },
    quayhang: { mode: AnchorMode.FIXED_CENTER, x: -395, y: -230, w: 790, h: 520 },

    // Ground floor chests (Rương báu - verified at y_from_bot=583 on 1280x720)
    moruong: { mode: AnchorMode.BOTTOM_CENTER, x: -380, y: 120, w: 460, h: 560 },

    // Machine production popup (BOTTOM_CENTER verified on 1280x720 & 1000x1000)
    sanxuat: { mode: AnchorMode.BOTTOM_CENTER, x: -380, y: 80, w: 760, h: 520 },
    fullkho: { mode: AnchorMode.FIXED_CENTER, x: -420, y: -260, w: 780, h: 480 },

    // System HUD & side regions
    kc: { mode: AnchorMode.STICKY_BR, x: 0, y: 100, w: 220, h: 420 },
    cam: { mode: AnchorMode.BOTTOM_CENTER, x: 40, y: 0, w: 600, h: 200 },
    xuongday: { mode: AnchorMode.BOTTOM_CENTER, x: -110, y: 0, w: 220, h: 90 },

    // Bug catching net tray (Vợt xanh)
    batbo: { mode: AnchorMode.BOTTOM_CENTER, x: -460, y: 30, w: 920, h: 580 },

    // Warehouse upgrade OCR strip (verified on 1280x720: clean digits strip only, excluding brick/bucket icons above)
    readkho: { mode: AnchorMode.FIXED_CENTER, x: -622, y: -119, w: 298, h: 32 },

    // Owl delivery (Giao hàng Cú - verified on 1280x720: orders on right, actions bottom-left)
    giaohangcu: { mode: AnchorMode.FIXED_CENTER, x: -20, y: -250, w: 480, h: 490 },
    kimcuongcu: { mode: AnchorMode.FIXED_CENTER, x: -480, y: 160, w: 360, h: 150 },
    owldetail: { mode: AnchorMode.FIXED_CENTER, x: -467, y: -211, w: 371, h: 250 },
    airshipshelf: { mode: AnchorMode.FIXED_CENTER, x: -474, y: -205, w: 794, h: 360 },

    // Clown free spin (Vòng quay chú hề - verified on 1280x720: center dx=+282, y_from_bot=143)
    chuhefree: { mode: AnchorMode.BOTTOM_CENTER, x: 180, y: 20, w: 260, h: 240 },
    chuhequay: { mode: AnchorMode.FIXED_CENTER, x: -160, y: -140, w: 320, h: 280 },
}

const UI_ANCHORS = {
    // Quit dialog ("Ở lại" green button - verified on 1280x720 at center 735, 496 -> dx=+95, dy=+136)
    quitStayButton: { mode: AnchorMode.FIXED_CENTER, x: 26, y: 116, w: 138, h: 40 },
    trayDismissSafeTap: { mode: AnchorMode.BOTTOM_CENTER, x: 485, y: 340, w: 40, h: 40 },
    closeTopRightSafeTap: { mode: AnchorMode.STICKY_TR, x: 35, y: 35, w: 36, h: 36 },

    // Ground return button ("XUỐNG" - verified on 1280x720 at center 638, 690 -> dx=-2, fromBot=30)
    groundReturnButton: { mode: AnchorMode.BOTTOM_CENTER, x: -30, y: 12, w: 60, h: 36 },

    // Ground floor interactive structures (verified on 1280x720 live screenshot & 1.28x KVTM scaling)
    sellStallOpenButton: { mode: AnchorMode.BOTTOM_CENTER, x: 153, y: 156, w: 60, h: 60 },
    warehouseOpenButton: { mode: AnchorMode.BOTTOM_CENTER, x: 345, y: 180, w: 60, h: 60 },
    owlOpenButton: { mode: AnchorMode.STICKY_TR, x: 28, y: 24, w: 56, h: 56 },
    truckOpenButton: { mode: AnchorMode.BOTTOM_CENTER, x: -215, y: 105, w: 60, h: 60 },
    airshipOpenButton: { mode: AnchorMode.BOTTOM_CENTER, x: 15, y: 207, w: 60, h: 60 },

    // Truck (Xe bò) modal anchors (exact 1.28x from measured 1000x1000 plan_truck_1000.png)
    truckCloseButton: { mode: AnchorMode.FIXED_CENTER, x: 407, y: -234, w: 36, h: 36 },
    truckCancelButton: { mode: AnchorMode.FIXED_CENTER, x: 200, y: 187, w: 156, h: 36 },

    // Airship (Khinh khí cầu) modal anchors (exact 1.28x from measured 1000x1000 plan_airship_1000.png)
    airshipCloseButton: { mode: AnchorMode.FIXED_CENTER, x: 315, y: -257, w: 36, h: 36 },
    airshipCancelButton: { mode: AnchorMode.FIXED_CENTER, x: 121, y: 205, w: 140, h: 36 },

    // Owl detail actions (exact 1.28x from measured 1000x1000 live_ld14_owl_open.png)
    owlDeleteButton: { mode: AnchorMode.FIXED_CENTER, x: -380, y: 230, w: 40, h: 40 },
    owlDeliverButton: { mode: AnchorMode.FIXED_CENTER, x: -305, y: 226, w: 116, h: 40 },
    owlCloseButton: { mode: AnchorMode.FIXED_CENTER, x: 407, y: -289, w: 36, h: 36 },

    // Friends bar tabs (exact 1.28x from measured 1000x1000 plan_friends_1000.png)
    friendsTabFacebook: { mode: AnchorMode.BOTTOM_CENTER, x: -386, y: 328, w: 140, h: 40 },
    friendsTabFriends: { mode: AnchorMode.BOTTOM_CENTER, x: -147, y: 330, w: 140, h: 40 },

    // Chest taps (verified on live 1280x720 KHO BÁU HẢI TẶC popup:
    // ship body below ruong-bau bubble at (485, 210) -> BOTTOM_CENTER dx=-155, fromBot=510;
    // modal is FIXED_CENTER: wooden chest at (340, 535) -> dx=-300, dy=+175; "MỞ NGAY" at (640, 434) -> dx=0, dy=+74)
    chestTapPrimary: { mode: AnchorMode.BOTTOM_CENTER, x: -175, y: 490, w: 40, h: 40 },
    chestTapSecondary: { mode: AnchorMode.FIXED_CENTER, x: -320, y: 155, w: 40, h: 40 },
    chestAltPrimary: { mode: AnchorMode.BOTTOM_CENTER, x: -212, y: 490, w: 40, h: 40 },
    chestAltSecondary: { mode: AnchorMode.FIXED_CENTER, x: -388, y: 172, w: 40, h: 40 },
    chestCollectTap: { mode: AnchorMode.FIXED_CENTER, x: -20, y: 54, w: 40, h: 40 },

    // Seed tray arrows (verified on 1280x720 cal_tray.png: left=210,526; right=542,526)
    seedNextArrow: { mode: AnchorMode.BOTTOM_CENTER, x: -118, y: 174, w: 40, h: 40 },
    seedPrevArrow: { mode: AnchorMode.BOTTOM_CENTER, x: -450, y: 174, w: 40, h: 40 },
    defaultBasketFallback: { mode: AnchorMode.BOTTOM_CENTER, x: -250, y: 220, w: 40, h: 40 },

    // Machine production panel (verified BOTTOM_CENTER on 1280x720 cal_machine.png & 1000x1000 const.js)
    // Slot centers: (-43, 515), (+34, 515), (+115, 515), (+34, 434), (+115, 434) from bottom-center
    makeSlotList: [
        { mode: AnchorMode.BOTTOM_CENTER, x: -65, y: 493, w: 44, h: 44 },
        { mode: AnchorMode.BOTTOM_CENTER, x: 12, y: 493, w: 44, h: 44 },
        { mode: AnchorMode.BOTTOM_CENTER, x: 93, y: 493, w: 44, h: 44 },
        { mode: AnchorMode.BOTTOM_CENTER, x: 12, y: 412, w: 44, h: 44 },
        { mode: AnchorMode.BOTTOM_CENTER, x: 93, y: 412, w: 44, h: 44 },
    ],
    // Big green production drop box (verified at 514, 363 -> dx=-126, fromBot=357)
    defaultProductDrop: { mode: AnchorMode.BOTTOM_CENTER, x: -166, y: 317, w: 80, h: 80 },
    makeNextArrow: { mode: AnchorMode.BOTTOM_CENTER, x: 162, y: 452, w: 36, h: 36 },
    // Machine repair green coin button inside info modal (verified live on 1280x720 at 940, 480 -> dx=+300, dy=+120)
    makeRepairConfirmButton: { mode: AnchorMode.FIXED_CENTER, x: 265, y: 101, w: 70, h: 38 },

    // Warehouse OCR tabs (verified on 1280x720 cal_warehouse.png: dx=-65, dy=-160 & -74)
    warehouseTab1: { mode: AnchorMode.FIXED_CENTER, x: -87, y: -182, w: 44, h: 44 },
    warehouseTab2: { mode: AnchorMode.FIXED_CENTER, x: -87, y: -96, w: 44, h: 44 },

    // Roadside stall (Quầy bán hàng) category tabs (verified on 1280x720 & 1000x1000)
    sellOptions: [
        { mode: AnchorMode.FIXED_CENTER, x: -83, y: -181, w: 44, h: 44 }, // 0: tree
        { mode: AnchorMode.FIXED_CENTER, x: -83, y: -95, w: 44, h: 44 },  // 1: goods
        { mode: AnchorMode.FIXED_CENTER, x: -83, y: 4, w: 44, h: 44 },    // 2: other
        { mode: AnchorMode.FIXED_CENTER, x: -83, y: 106, w: 44, h: 44 },  // 3: mineral
        { mode: AnchorMode.FIXED_CENTER, x: -83, y: 187, w: 44, h: 44 },  // 4: events
    ],
    // 8 visible stall slots (for buy8SlotItem - verified on 1280x720 cal_stall2.png)
    sellSlotList: [
        { mode: AnchorMode.FIXED_CENTER, x: -290, y: -120, w: 64, h: 64 },
        { mode: AnchorMode.FIXED_CENTER, x: -130, y: -120, w: 64, h: 64 },
        { mode: AnchorMode.FIXED_CENTER, x: 50, y: -120, w: 64, h: 64 },
        { mode: AnchorMode.FIXED_CENTER, x: 210, y: -120, w: 64, h: 64 },
        { mode: AnchorMode.FIXED_CENTER, x: -290, y: 110, w: 64, h: 64 },
        { mode: AnchorMode.FIXED_CENTER, x: -130, y: 110, w: 64, h: 64 },
        { mode: AnchorMode.FIXED_CENTER, x: 50, y: 110, w: 64, h: 64 },
        { mode: AnchorMode.FIXED_CENTER, x: 210, y: 110, w: 64, h: 64 },
    ],
    // Quantity '-' & '+' buttons (top row "Số lượng:", verified live on 1280x720 check_ngoc_xb.png: minus 904,323 -> dx=+264, dy=-37; plus 1088,323 -> dx=+448, dy=-37)
    sellQuantityMinusButton: { mode: AnchorMode.FIXED_CENTER, x: 244, y: -57, w: 40, h: 40 },
    sellQuantityPlusButton: { mode: AnchorMode.FIXED_CENTER, x: 428, y: -51, w: 40, h: 40 },
    // Price '+' button (bottom row "Giá bán:", verified 83 design px directly below Số lượng '+' -> dx=+448, dy=+52)
    sellPricePlusButton: { mode: AnchorMode.FIXED_CENTER, x: 428, y: 32, w: 40, h: 40 },
    sellAdsCheckbox: { mode: AnchorMode.FIXED_CENTER, x: 341, y: 156, w: 38, h: 38 },
    sellConfirmButton: { mode: AnchorMode.FIXED_CENTER, x: 313, y: 224, w: 90, h: 44 },
    sellOtherConfirmButton: { mode: AnchorMode.FIXED_CENTER, x: -34, y: 111, w: 60, h: 44 },
    sellAdsBoostConfirmButton: { mode: AnchorMode.FIXED_CENTER, x: -30, y: 235, w: 60, h: 44 },
    sellAdsBoostCloseButton: { mode: AnchorMode.FIXED_CENTER, x: 112, y: -274, w: 44, h: 44 },
    sellShelfSwipeRightStart: { mode: AnchorMode.FIXED_CENTER, x: -345, y: 53, w: 20, h: 20 },
    sellShelfSwipeRightEnd: { mode: AnchorMode.FIXED_CENTER, x: 302, y: 53, w: 20, h: 20 },
    sellShelfSwipeLeftStart: { mode: AnchorMode.FIXED_CENTER, x: 302, y: 53, w: 20, h: 20 },
    sellShelfSwipeLeftEnd: { mode: AnchorMode.FIXED_CENTER, x: -345, y: 53, w: 20, h: 20 },

    // Friend house bar (verified on 1280x720 cal_friends.png: y_from_bot=230, x=190,348,508,668,828 -> step 160)
    friendHouseList: [
        { mode: AnchorMode.BOTTOM_CENTER, x: -480, y: 200, w: 60, h: 60 },
        { mode: AnchorMode.BOTTOM_CENTER, x: -322, y: 200, w: 60, h: 60 },
        { mode: AnchorMode.BOTTOM_CENTER, x: -162, y: 200, w: 60, h: 60 },
        { mode: AnchorMode.BOTTOM_CENTER, x: -2, y: 200, w: 60, h: 60 },
        { mode: AnchorMode.BOTTOM_CENTER, x: 158, y: 200, w: 60, h: 60 },
    ],

    // Livestock event modal anchors (converted from 1000x1000 design coordinates to Gate 0 anchors)
    makeEventsBottomTap: { mode: AnchorMode.BOTTOM_CENTER, x: -135, y: 47, w: 40, h: 40 },
    makeEventsSwipeStart: { mode: AnchorMode.FIXED_CENTER, x: -461, y: 53, w: 20, h: 20 },
    makeEventsSwipeEnd: { mode: AnchorMode.FIXED_CENTER, x: 358, y: 53, w: 20, h: 20 },
    makeEventsItemTap: { mode: AnchorMode.FIXED_CENTER, x: -263, y: 118, w: 40, h: 40 },
    makeEventsDragStart: { mode: AnchorMode.FIXED_CENTER, x: -122, y: -165, w: 40, h: 40 },
    makeEventsDragEnd: { mode: AnchorMode.FIXED_CENTER, x: -364, y: 54, w: 40, h: 40 },

    // Launcher & login fallback regions (updated after Phase 0B new Launcher capture)
    loginAccountTap: { mode: AnchorMode.DYNAMIC_PERCENT, x: 85.9, y: 91.9, w: 0.001, h: 0.001 },
    loginSkipTap: { mode: AnchorMode.DYNAMIC_PERCENT, x: 97.1, y: 97.1, w: 0.001, h: 0.001 },
}

// ===== Native 1:1 (1000x1000) Legacy Compatibility Anchors (exact v4.0.1 parity) =====

const pctPoint = (x, y) => ({ mode: AnchorMode.DYNAMIC_PERCENT, x, y, w: 0.001, h: 0.001 })
const pctRect = (x, y, w, h) => ({ mode: AnchorMode.DYNAMIC_PERCENT, x, y, w, h })

const LEGACY_1000_ROI_ANCHORS = {
    '1': pctRect(0, 0, 50, 50),
    '2': pctRect(50, 0, 50, 50),
    '3': pctRect(0, 50, 50, 50),
    '4': pctRect(50, 50, 50, 50),
    '12': pctRect(0, 0, 100, 50),
    '34': pctRect(0, 50, 100, 50),
    '13': pctRect(0, 0, 50, 100),
    '24': pctRect(50, 0, 50, 100),

    caytrong: pctRect(17.6, 78.0, 23.4, 15.6),
    thuhoach: pctRect(28.1, 75.0, 10.0, 10.3),
    bando: pctRect(1.5, 34.3, 40.0, 40.0),
    quayhang: pctRect(20.0, 34.1, 60.0, 40.0),
    moruong: pctRect(29.3, 51.0, 20.0, 20.0),
    // v4.0.1 makeItems searched emptyProductionSlot in p3 ([0,500..500,1000])
    sanxuat: pctRect(0, 50, 50, 50),
    // Cover both v4.0.1 fullkho (172,301,582,304) and p1 (0,0,500,500)
    fullkho: pctRect(0, 0, 78.0, 62.0),
    kc: pctRect(85.0, 59.0, 15.0, 31.0),
    cam: pctRect(54.0, 85.0, 46.0, 15.0),
    xuongday: pctRect(40.0, 92.0, 22.0, 8.0),
    batbo: pctRect(27.5, 51.7, 55.0, 45.4),
    readkho: pctRect(1.7, 40.5, 22.5, 2.5),
    giaohangcu: pctRect(49.2, 31.2, 34.5, 35.9),
    kimcuongcu: pctRect(14.9, 64.6, 21.7, 7.5),
    owldetail: pctRect(13.5, 33.5, 29.0, 19.5),
    airshipshelf: pctRect(13.0, 34.0, 62.0, 28.0),
    chuhefree: pctRect(67.5, 85.8, 11.5, 12.5),
    chuhequay: pctRect(45.3, 47.1, 9.7, 6.8),
}

const LEGACY_1000_UI_ANCHORS = {
    // Verified live on LDPlayer 14 1000x1000: green "Ở lại" button is [519..625, 588..616] -> center (572, 602)
    quitStayButton: pctPoint(57.2, 60.2),
    openGameStayButton: pctPoint(57.2, 60.2),
    trayDismissSafeTap: pctPoint(94.6, 4.6),
    closeTopRightSafeTap: pctPoint(94.6, 4.6),
    groundReturnButton: pctPoint(50.63, 97.78),

    sellStallOpenButton: pctPoint(64.3, 85.5),
    sellEventStallOpenButton: pctPoint(66.25, 83.7),
    warehouseOpenButton: pctPoint(80.0, 84.4),
    owlOpenButton: pctPoint(95.5, 4.6),
    truckOpenButton: pctPoint(35.5, 89.5),
    airshipOpenButton: pctPoint(53.5, 81.5),

    truckCloseButton: pctPoint(83.2, 33.1),
    truckCancelButton: pctPoint(71.7, 66.0),

    airshipCloseButton: pctPoint(76.0, 31.3),
    airshipCancelButton: pctPoint(64.9, 67.4),

    owlDeleteButton: pctPoint(21.9, 69.5),
    owlDeliverButton: pctPoint(30.7, 69.2),
    owlCloseButton: pctPoint(83.2, 28.8),

    friendsTabFacebook: pctPoint(25.3, 72.8),
    friendsTabFriends: pctPoint(44.0, 72.6),

    chestTapPrimary: pctPoint(37.0, 62.7),
    chestTapSecondary: pctPoint(26.5, 63.0),
    chestAltPrimary: pctPoint(35.0, 54.7),
    chestAltSecondary: pctPoint(21.25, 65.0),
    chestCollectTap: pctPoint(50.0, 56.8),

    seedNextArrow: pctPoint(42.2, 85.2),
    seedPrevArrow: pctPoint(16.5, 84.3),
    defaultBasketFallback: pctPoint(32.3, 80.5),

    makeSlotList: [
        pctPoint(45.6, 60.3),
        pctPoint(52.1, 60.3),
        pctPoint(58.6, 60.3),
        pctPoint(52.1, 66.8),
        pctPoint(58.6, 66.8),
    ],
    defaultProductDrop: pctPoint(40.5, 72.5),
    makeNextArrow: pctPoint(64.1, 63.3),
    makeRepairConfirmButton: pctPoint(73.5, 60.0),

    warehouseTab1: pctPoint(44.8, 37.3),
    warehouseTab2: pctPoint(44.8, 44.3),

    sellOptions: [
        pctPoint(45.2, 37.6),
        pctPoint(45.2, 44.3),
        pctPoint(45.2, 52.0),
        pctPoint(45.2, 60.0),
        pctPoint(45.2, 66.3),
    ],
    sellSlotList: [
        pctPoint(30.0, 43.5),
        pctPoint(41.25, 43.5),
        pctPoint(57.5, 43.5),
        pctPoint(69.5, 43.5),
        pctPoint(30.0, 62.0),
        pctPoint(41.25, 62.0),
        pctPoint(57.5, 62.0),
        pctPoint(69.5, 62.0),
    ],
    sellQuantityMinusButton: pctPoint(70.63, 47.11),
    sellQuantityPlusButton: pctPoint(85.0, 47.6),
    sellPricePlusButton: pctPoint(85.0, 54.1),
    sellAdsCheckbox: pctPoint(78.1, 63.7),
    sellConfirmButton: pctPoint(78.0, 69.2),
    sellOtherConfirmButton: pctPoint(49.7, 60.4),
    sellAdsBoostConfirmButton: pctPoint(50.0, 70.1),
    sellAdsBoostCloseButton: pctPoint(60.5, 30.3),
    sellEventAdsBoostConfirmButton: pctPoint(50.0, 73.4),
    sellEventAdsBoostCloseButton: pctPoint(62.5, 27.0),
    sellShelfSwipeRightStart: pctPoint(23.8, 54.9),
    sellShelfSwipeRightEnd: pctPoint(74.4, 54.9),
    sellShelfSwipeLeftStart: pctPoint(74.4, 54.9),
    sellShelfSwipeLeftEnd: pctPoint(23.8, 54.9),
    sellEventShelfSwipeLeftStart: pctPoint(80.0, 58.1),
    sellEventShelfSwipeLeftEnd: pctPoint(14.75, 58.1),

    friendHouseList: [
        pctPoint(14.5, 81.3),
        pctPoint(27.5, 81.3),
        pctPoint(40.5, 81.3),
        pctPoint(53.5, 81.3),
        pctPoint(66.5, 81.3),
    ],

    makeEventsBottomTap: pctPoint(41.0, 94.8),
    makeEventsSwipeStart: pctPoint(14.75, 54.9),
    makeEventsSwipeEnd: pctPoint(78.75, 54.9),
    makeEventsItemTap: pctPoint(31.0, 60.8),
    makeEventsDragStart: pctPoint(42.0, 38.7),
    makeEventsDragEnd: pctPoint(23.1, 55.8),

    loginAccountTap: pctPoint(85.9, 91.9),
    loginSkipTap: pctPoint(97.1, 97.1),
}

function getRoiAnchor(findPosition, geometry = null) {
    if (!findPosition) return null
    if (typeof findPosition === 'object' && findPosition.mode) {
        return findPosition
    }
    const key = String(findPosition)
    if (geometry && geometry.isSquare1to1 && LEGACY_1000_ROI_ANCHORS[key]) {
        return LEGACY_1000_ROI_ANCHORS[key]
    }
    return ROI_ANCHORS[key] || null
}

function getUiAnchors(geometry = null) {
    if (geometry && geometry.isSquare1to1) {
        return LEGACY_1000_UI_ANCHORS
    }
    return UI_ANCHORS
}

function getTruckSlotSpecs(geometry) {
    const specs = []
    if (geometry && geometry.isSquare1to1) {
        const s = geometry.squareScale
        const cols = [153, 266, 380]
        const rows = [314, 449]
        for (let r = 0; r < rows.length; r++) {
            for (let c = 0; c < cols.length; c++) {
                const ix = Math.round(cols[c] * s)
                const iy = Math.round(rows[r] * s)
                specs.push({
                    index: r * 3 + c,
                    tap: { x: Math.round((cols[c] + 46) * s), y: Math.round((rows[r] + 72) * s) },
                    iconRect: { x: ix, y: iy, w: Math.round(46 * s), h: Math.round(42 * s) },
                    qtyRect: { x: Math.round((cols[c] + 44) * s), y: Math.round((rows[r] + 11) * s), w: Math.round(54 * s), h: Math.round(24 * s) },
                    scales: [0.35, 0.40, 0.45, 0.50, 0.55].map((v) => Number((v * s).toFixed(3))),
                })
            }
        }
        return specs
    }

    // Gate 0 FIXED_CENTER (exact 1.28x from 1000x1000 modal coordinates)
    const rs = geometry ? geometry.renderScale : 1
    const colDx = [-444, -299.5, -153.6]
    const rowDy = [-238.1, -65.3]
    for (let r = 0; r < rowDy.length; r++) {
        for (let c = 0; c < colDx.length; c++) {
            const origin = geometry.resolveRegionToScreen({
                mode: AnchorMode.FIXED_CENTER,
                x: colDx[c],
                y: rowDy[r],
                w: 58.9,
                h: 53.8,
            })
            const qtyOrigin = geometry.resolveRegionToScreen({
                mode: AnchorMode.FIXED_CENTER,
                x: colDx[c] + 56.3,
                y: rowDy[r] + 14.1,
                w: 69.1,
                h: 30.7,
            })
            const tapPt = geometry.resolvePointToScreen({
                mode: AnchorMode.FIXED_CENTER,
                x: colDx[c] + 59,
                y: rowDy[r] + 92,
                w: 0.001,
                h: 0.001,
            })
            specs.push({
                index: r * 3 + c,
                tap: { x: tapPt.x, y: tapPt.y },
                iconRect: { x: origin.left, y: origin.top, w: origin.width, h: origin.height },
                qtyRect: { x: qtyOrigin.left, y: qtyOrigin.top, w: qtyOrigin.width, h: qtyOrigin.height },
                scales: [0.45, 0.51, 0.57, 0.64, 0.70].map((v) => Number((v * rs).toFixed(3))),
            })
        }
    }
    return specs
}

function getAirshipSlotSpecs(geometry) {
    const specs = []
    if (geometry && geometry.isSquare1to1) {
        const s = geometry.squareScale
        const cols = [198, 337, 476, 615]
        const rows = [386, 529]
        for (let r = 0; r < rows.length; r++) {
            for (let c = 0; c < cols.length; c++) {
                const ix = Math.round(cols[c] * s)
                const iy = Math.round(rows[r] * s)
                specs.push({
                    index: r * 4 + c,
                    tap: { x: Math.round((cols[c] + 34) * s), y: Math.round((rows[r] + 35) * s) },
                    iconRect: { x: ix, y: iy, w: Math.round(68 * s), h: Math.round(56 * s) },
                    qtyRect: { x: Math.round((cols[c] + 4) * s), y: Math.round((rows[r] + 52) * s), w: Math.round(60 * s), h: Math.round(24 * s) },
                    scales: [0.50, 0.56, 0.62, 0.68, 0.74].map((v) => Number((v * s).toFixed(3))),
                })
            }
        }
        return specs
    }

    const rs = geometry ? geometry.renderScale : 1
    const colDx = [-386.6, -208.6, -30.7, 147.2]
    const rowDy = [-145.9, 37.1]
    for (let r = 0; r < rowDy.length; r++) {
        for (let c = 0; c < colDx.length; c++) {
            const iconR = geometry.resolveRegionToScreen({
                mode: AnchorMode.FIXED_CENTER,
                x: colDx[c],
                y: rowDy[r],
                w: 87.0,
                h: 71.7,
            })
            const qtyR = geometry.resolveRegionToScreen({
                mode: AnchorMode.FIXED_CENTER,
                x: colDx[c] + 5.1,
                y: rowDy[r] + 66.6,
                w: 76.8,
                h: 30.7,
            })
            const tapPt = geometry.resolvePointToScreen({
                mode: AnchorMode.FIXED_CENTER,
                x: colDx[c] + 43.5,
                y: rowDy[r] + 44.8,
                w: 0.001,
                h: 0.001,
            })
            specs.push({
                index: r * 4 + c,
                tap: { x: tapPt.x, y: tapPt.y },
                iconRect: { x: iconR.left, y: iconR.top, w: iconR.width, h: iconR.height },
                qtyRect: { x: qtyR.left, y: qtyR.top, w: qtyR.width, h: qtyR.height },
                scales: [0.64, 0.72, 0.79, 0.87, 0.95].map((v) => Number((v * rs).toFixed(3))),
            })
        }
    }
    return specs
}

function getOwlDetailRect(geometry) {
    const anchor = getRoiAnchor('owldetail', geometry)
    const r = geometry.resolveRegionToScreen(anchor)
    return { x: r.left, y: r.top, w: r.width, h: r.height }
}

function getAirshipShelfRect(geometry) {
    const anchor = getRoiAnchor('airshipshelf', geometry)
    const r = geometry.resolveRegionToScreen(anchor)
    return { x: r.left, y: r.top, w: r.width, h: r.height }
}

module.exports = {
    ROI_ANCHORS,
    UI_ANCHORS,
    LEGACY_1000_ROI_ANCHORS,
    LEGACY_1000_UI_ANCHORS,
    getRoiAnchor,
    getUiAnchors,
    getTruckSlotSpecs,
    getAirshipSlotSpecs,
    getOwlDetailRect,
    getAirshipShelfRect,
}
