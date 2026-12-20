const fs = require('fs')
const path = require('path')
const tradeCoordinator = require('../engine/tradeCoordinator')
const {
    UNKNOWN_DIR,
    loadCatalog,
    listUnknownIcons,
    labelUnknownIcon,
    deleteUnknownIcon,
} = require('../games/sky-garden/itemMatcher')

const SELL_OPTION_BY_CATEGORY = {
    tree: 0,
    goods: 1,
    other: 2,
    mineral: 3,
    events: 4,
}

const getTradeStatus = (req, res) => {
    const catalog = loadCatalog()
    res.json({
        ...tradeCoordinator.getSnapshot(),
        catalogCount: catalog.length,
        unknownCount: listUnknownIcons().length,
    })
}

const getUnknownIcons = (req, res) => {
    res.json({
        catalogCount: loadCatalog().length,
        items: listUnknownIcons(),
    })
}

const viewUnknownIcon = (req, res) => {
    const safeFile = path.basename(String(req.params.file || ''))
    if (!safeFile || !safeFile.endsWith('.png')) {
        return res.status(400).json({ error: 'Tên file không hợp lệ' })
    }
    const target = path.join(UNKNOWN_DIR, safeFile)
    if (!fs.existsSync(target)) {
        return res.status(404).json({ error: 'Không tìm thấy ảnh' })
    }
    res.sendFile(target)
}

const postLabelUnknownIcon = async (req, res) => {
    try {
        const { unknownFile, itemKey, category = 'goods', sellOption } = req.body || {}
        const resolvedOption = sellOption !== undefined
            ? Number(sellOption)
            : (SELL_OPTION_BY_CATEGORY[category] ?? 1)
        const result = await labelUnknownIcon({
            unknownFile,
            itemKey,
            category,
            sellOption: resolvedOption,
        })
        res.json({ success: true, ...result })
    } catch (err) {
        res.status(400).json({ error: err.message || String(err) })
    }
}

const removeUnknownIcon = (req, res) => {
    try {
        const ok = deleteUnknownIcon(req.params.file)
        if (!ok) return res.status(404).json({ error: 'Không tìm thấy ảnh' })
        res.json({ success: true })
    } catch (err) {
        res.status(400).json({ error: err.message || String(err) })
    }
}

const triggerCollectWarehouseIcons = async (req, res) => {
    try {
        const { deviceId, pages = 2 } = req.body || {}
        if (!deviceId) return res.status(400).json({ error: 'Thiếu deviceId' })
        const { collectWarehouseFromDevice } = require('../../../scripts/collect_warehouse_icons')
        const summary = await collectWarehouseFromDevice(String(deviceId), { pages: Number(pages) || 2 })
        res.json({ success: true, summary })
    } catch (err) {
        res.status(500).json({ error: err.message || String(err) })
    }
}

module.exports = {
    getTradeStatus,
    getUnknownIcons,
    viewUnknownIcon,
    postLabelUnknownIcon,
    removeUnknownIcon,
    triggerCollectWarehouseIcons,
}
