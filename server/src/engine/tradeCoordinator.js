const { EventEmitter } = require('events')

const TradeState = {
    QUEUED: 'QUEUED',
    LISTING: 'LISTING',
    READY: 'READY',
    BUYING: 'BUYING',
    DONE: 'DONE',
    OUT_OF_STOCK: 'OUT_OF_STOCK',
    STALL_FULL: 'STALL_FULL',
    SUPPLIER_OFFLINE: 'SUPPLIER_OFFLINE',
    TIMEOUT: 'TIMEOUT',
    ABORTED: 'ABORTED',
}

const TERMINAL_STATES = new Set([
    TradeState.DONE,
    TradeState.OUT_OF_STOCK,
    TradeState.STALL_FULL,
    TradeState.SUPPLIER_OFFLINE,
    TradeState.TIMEOUT,
    TradeState.ABORTED,
])

class TradeCoordinator extends EventEmitter {
    constructor() {
        super()
        this.setMaxListeners(50)
        this.suppliers = new Map() // deviceId -> { deviceId, registeredAt, meta, lastPollAt }
        this.queues = new Map() // supplierId -> [tradeId, ...]
        this.trades = new Map() // tradeId -> trade object
        this.activeBySupplier = new Map() // supplierId -> tradeId
        this.waiters = new Map() // tradeId -> { resolveReady, rejectReady }
        this.doneWaiters = new Map() // tradeId -> { resolveDone }
        this.seq = 1
    }

    _nextId() {
        return `tr_${Date.now()}_${this.seq++}`
    }

    registerSupplier(deviceId, meta = {}) {
        if (!deviceId) return null
        const entry = {
            deviceId: String(deviceId),
            registeredAt: Date.now(),
            lastPollAt: Date.now(),
            meta: { ...meta },
        }
        this.suppliers.set(entry.deviceId, entry)
        if (!this.queues.has(entry.deviceId)) {
            this.queues.set(entry.deviceId, [])
        }
        this.emit('update', this.getSnapshot())
        return entry
    }

    isSupplierOnline(deviceId) {
        return this.suppliers.has(String(deviceId || ''))
    }

    _finishTrade(trade, terminalState, extra = {}) {
        if (!trade || TERMINAL_STATES.has(trade.state)) return trade
        trade.state = terminalState
        trade.finishedAt = Date.now()
        trade.updatedAt = trade.finishedAt
        Object.assign(trade, extra)

        // Release supplier mutex
        if (this.activeBySupplier.get(trade.supplierId) === trade.id) {
            this.activeBySupplier.delete(trade.supplierId)
        }
        const q = this.queues.get(trade.supplierId)
        if (q) {
            const idx = q.indexOf(trade.id)
            if (idx !== -1) q.splice(idx, 1)
        }

        const w = this.waiters.get(trade.id)
        if (w) {
            this.waiters.delete(trade.id)
            w.resolveReady({ ...trade })
        }
        const dw = this.doneWaiters.get(trade.id)
        if (dw) {
            this.doneWaiters.delete(trade.id)
            dw.resolveDone({ ...trade })
        }

        // Keep only recent 40 finished trades for UI inspection
        if (this.trades.size > 60) {
            for (const [id, t] of this.trades.entries()) {
                if (TERMINAL_STATES.has(t.state)) {
                    this.trades.delete(id)
                }
                if (this.trades.size <= 40) break
            }
        }
        this.emit('update', this.getSnapshot())
        return trade
    }

    unregisterDevice(deviceId) {
        const id = String(deviceId || '')
        if (!id) return
        this.suppliers.delete(id)

        // Abort all non-terminal trades involving this device (as supplier OR main)
        for (const trade of this.trades.values()) {
            if (TERMINAL_STATES.has(trade.state)) continue
            if (trade.supplierId === id) {
                this._finishTrade(trade, TradeState.SUPPLIER_OFFLINE, { error: 'Supplier stopped/offline' })
            } else if (trade.mainId === id) {
                this._finishTrade(trade, TradeState.ABORTED, { error: 'Main account stopped' })
            }
        }
        this.queues.delete(id)
        this.activeBySupplier.delete(id)
        this.emit('update', this.getSnapshot())
    }

    /**
     * Main account enqueues a supply request and waits until the supplier marks it READY,
     * or returns a terminal error state (OUT_OF_STOCK, STALL_FULL, SUPPLIER_OFFLINE, TIMEOUT, ABORTED).
     */
    async requestSupply({ mainId, supplierId, source = 'order', items = [], timeoutMs = 90000, isStopped = null }) {
        const supId = String(supplierId || '')
        const mId = String(mainId || '')
        if (!supId || !this.suppliers.has(supId)) {
            return { id: null, state: TradeState.SUPPLIER_OFFLINE, listedSlots: [], outOfStock: [], error: 'Acc phụ chưa trực tuyến' }
        }
        if (!Array.isArray(items) || items.length === 0) {
            return { id: null, state: TradeState.DONE, listedSlots: [], outOfStock: [] }
        }

        const tradeId = this._nextId()
        const trade = {
            id: tradeId,
            mainId: mId,
            supplierId: supId,
            source,
            items: items.map((it) => ({
                itemKey: it.itemKey,
                option: it.option ?? 1,
                totalMissing: it.totalMissing || 0,
                stacks: Array.isArray(it.stacks) && it.stacks.length > 0 ? [...it.stacks] : [Math.min(10, it.totalMissing || 1)],
            })),
            state: TradeState.QUEUED,
            listedSlots: [],
            outOfStock: [],
            error: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            finishedAt: null,
        }

        this.trades.set(tradeId, trade)
        if (!this.queues.has(supId)) this.queues.set(supId, [])
        this.queues.get(supId).push(tradeId)
        this.emit('update', this.getSnapshot())

        const effectiveTimeout = Math.max(5000, Number(timeoutMs) || 90000)

        return new Promise((resolveReady) => {
            this.waiters.set(tradeId, { resolveReady })

            const deadline = Date.now() + effectiveTimeout
            const pollTimer = setInterval(() => {
                if (TERMINAL_STATES.has(trade.state) || !this.waiters.has(tradeId)) {
                    clearInterval(pollTimer)
                    return
                }
                if (typeof isStopped === 'function' && isStopped()) {
                    clearInterval(pollTimer)
                    this._finishTrade(trade, TradeState.ABORTED, { error: 'Main stopped while waiting' })
                    return
                }
                if (!this.suppliers.has(supId)) {
                    clearInterval(pollTimer)
                    this._finishTrade(trade, TradeState.SUPPLIER_OFFLINE, { error: 'Supplier went offline' })
                    return
                }
                if (Date.now() >= deadline) {
                    clearInterval(pollTimer)
                    this._finishTrade(trade, TradeState.TIMEOUT, { error: `Timeout after ${effectiveTimeout}ms` })
                }
            }, 300)
            if (typeof pollTimer.unref === 'function') pollTimer.unref()
        })
    }

    /**
     * Supplier polls for the next FIFO trade request (returns null if idle or stopped).
     * Acquires the per-supplier mutex so only one main account is served at a time.
     */
    async waitNextRequest(supplierId, pollMs = 1000, isStopped = null) {
        const supId = String(supplierId || '')
        const sup = this.suppliers.get(supId)
        if (!sup) return null
        sup.lastPollAt = Date.now()

        const checkQueue = () => {
            if (!this.suppliers.has(supId)) return null
            if (this.activeBySupplier.has(supId)) {
                const active = this.trades.get(this.activeBySupplier.get(supId))
                if (active && !TERMINAL_STATES.has(active.state)) return null
                this.activeBySupplier.delete(supId)
            }
            const q = this.queues.get(supId) || []
            while (q.length > 0) {
                const nextId = q[0]
                const trade = this.trades.get(nextId)
                if (!trade || TERMINAL_STATES.has(trade.state)) {
                    q.shift()
                    continue
                }
                q.shift()
                this.activeBySupplier.set(supId, trade.id)
                trade.state = TradeState.LISTING
                trade.updatedAt = Date.now()
                this.emit('update', this.getSnapshot())
                return { ...trade }
            }
            return null
        }

        const immediate = checkQueue()
        if (immediate) return immediate

        const waitMs = Math.max(100, Math.min(5000, Number(pollMs) || 1000))
        const stepMs = Math.min(200, waitMs)
        let waited = 0
        while (waited < waitMs) {
            if (typeof isStopped === 'function' && isStopped()) return null
            if (!this.suppliers.has(supId)) return null
            await new Promise((r) => setTimeout(r, stepMs))
            waited += stepMs
            const next = checkQueue()
            if (next) return next
        }
        return null
    }

    reportSupplierReady(tradeId, { listedSlots = [], outOfStock = [], stallFull = false, error = null } = {}) {
        const trade = this.trades.get(tradeId)
        if (!trade || TERMINAL_STATES.has(trade.state)) return null

        trade.listedSlots = Array.isArray(listedSlots) ? listedSlots : []
        trade.outOfStock = Array.isArray(outOfStock) ? outOfStock : []
        trade.error = error || null
        trade.updatedAt = Date.now()

        if (stallFull && trade.listedSlots.length === 0) {
            return this._finishTrade(trade, TradeState.STALL_FULL, { error: error || 'Quầy hàng Acc phụ đầy' })
        }
        if (trade.listedSlots.length === 0) {
            return this._finishTrade(trade, TradeState.OUT_OF_STOCK, { error: error || 'Acc phụ hết hàng' })
        }

        trade.state = TradeState.READY
        const w = this.waiters.get(tradeId)
        if (w) {
            this.waiters.delete(tradeId)
            w.resolveReady({ ...trade })
        }
        this.emit('update', this.getSnapshot())
        return { ...trade }
    }

    markMainBuying(tradeId) {
        const trade = this.trades.get(tradeId)
        if (!trade || TERMINAL_STATES.has(trade.state)) return null
        trade.state = TradeState.BUYING
        trade.updatedAt = Date.now()
        this.emit('update', this.getSnapshot())
        return { ...trade }
    }

    async waitMainDone(tradeId, timeoutMs = 90000, isStopped = null) {
        const trade = this.trades.get(tradeId)
        if (!trade || TERMINAL_STATES.has(trade.state)) return trade ? { ...trade } : null

        return new Promise((resolveDone) => {
            this.doneWaiters.set(tradeId, { resolveDone })
            const deadline = Date.now() + Math.max(5000, Number(timeoutMs) || 90000)
            const timer = setInterval(() => {
                if (TERMINAL_STATES.has(trade.state) || !this.doneWaiters.has(tradeId)) {
                    clearInterval(timer)
                    return
                }
                if (typeof isStopped === 'function' && isStopped()) {
                    clearInterval(timer)
                    this._finishTrade(trade, TradeState.SUPPLIER_OFFLINE, { error: 'Supplier stopped before buy finished' })
                    return
                }
                if (Date.now() >= deadline) {
                    clearInterval(timer)
                    this._finishTrade(trade, TradeState.TIMEOUT, { error: 'Main buy timeout' })
                }
            }, 300)
            if (typeof timer.unref === 'function') timer.unref()
        })
    }

    reportMainDone(tradeId, meta = {}) {
        const trade = this.trades.get(tradeId)
        if (!trade || TERMINAL_STATES.has(trade.state)) return null
        return this._finishTrade(trade, TradeState.DONE, { buyMeta: meta })
    }

    reportMainAborted(tradeId, reason = 'aborted') {
        const trade = this.trades.get(tradeId)
        if (!trade || TERMINAL_STATES.has(trade.state)) return null
        return this._finishTrade(trade, TradeState.ABORTED, { error: reason })
    }

    getSnapshot() {
        const suppliers = Array.from(this.suppliers.values()).map((s) => ({
            ...s,
            queueLength: (this.queues.get(s.deviceId) || []).length,
            activeTradeId: this.activeBySupplier.get(s.deviceId) || null,
        }))
        const trades = Array.from(this.trades.values())
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, 20)
            .map((t) => ({ ...t }))
        return { suppliers, trades }
    }

    resetAll() {
        for (const trade of this.trades.values()) {
            if (!TERMINAL_STATES.has(trade.state)) {
                this._finishTrade(trade, TradeState.ABORTED, { error: 'reset' })
            }
        }
        this.suppliers.clear()
        this.queues.clear()
        this.trades.clear()
        this.activeBySupplier.clear()
        this.waiters.clear()
        this.doneWaiters.clear()
    }
}

module.exports = new TradeCoordinator()
module.exports.TradeCoordinator = TradeCoordinator
module.exports.TradeState = TradeState
module.exports.TERMINAL_STATES = TERMINAL_STATES
