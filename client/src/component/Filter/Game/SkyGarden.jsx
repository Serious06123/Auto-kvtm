import React, { useEffect, useMemo, useState } from 'react'
import { Checkbox, Col, Row, Select, Button, InputNumber, Flex, Tabs, Divider, notification, message, Modal, Input, Popconfirm, Space } from 'antd'
import * as styles from './SkyGarden.module.css'
import axios from 'axios'
import CreateAutoModal from './CreateAutoModal'
import { PlayCircleOutlined, EditOutlined, PlusOutlined, SyncOutlined, SaveOutlined, DeleteOutlined, RocketOutlined } from '@ant-design/icons'

const STORAGE_KEY = 'auto_kvtm_skygarden_last'
// Khóa tạm các tính năng đơn hàng & phối hợp 2 máy đang phát triển; đổi thành true khi mở lại
const ENABLE_ORDERS_BETA = false

// const CATS is no longer static. We determine categories dynamically from the auto options.

const normalizeCategory = (item) => {
  if (item.category) return item;
  const k = (item.key || '').toLowerCase();
  const isEvent =
    k.includes('vpsk') ||
    k.includes('trong-cay-sk') ||
    k.includes('thanh-tuu') ||
    k.includes('chuyen-vpsk') ||
    k.includes('xa-vpsk');
  return { ...item, category: isEvent ? 'event' : item.category };
};

const SkyGarden = (props) => {
  const { selectedGame } = props

  const [selectedAuto, setSelectedAuto] = useState('') // gửi lên backend
  const [selectedByCat, setSelectedByCat] = useState({})
  const [activeCatTab, setActiveCatTab] = useState('tree')

  const [frequency, setFrequency] = useState(9999)
  const [quantity, setQuantity] = useState(9999)
  const [khoFrequency, setKhoFrequency] = useState(1) // <- Thêm biến cài đặt tần suất quét kho
  const [openGameFrequency, setOpenGameFrequency] = useState(50)
  const [noRestartIfOpen, setNoRestartIfOpen] = useState(true)
  const [noRestartPeriodic, setNoRestartPeriodic] = useState(false)
  const [giaoHangCuFrequency, setGiaoHangCuFrequency] = useState(1)
  const [giaoHangCuDailyFree, setGiaoHangCuDailyFree] = useState(true)
  const [giaoHangCuDailyGem, setGiaoHangCuDailyGem] = useState(false)
  const [giaoHangCuRegular, setGiaoHangCuRegular] = useState(true)
  const [giaoHangCuDeleteInvalid, setGiaoHangCuDeleteInvalid] = useState(false)
  const [giaoHangCuReactivateGem, setGiaoHangCuReactivateGem] = useState(false)
  const [giaoHangCuUseSupplier, setGiaoHangCuUseSupplier] = useState(false)
  const [deviceRole, setDeviceRole] = useState('normal')
  const [xeBoFrequency, setXeBoFrequency] = useState(1)
  const [xeBoOnMissing, setXeBoOnMissing] = useState('hybrid')
  const [khinhKhiCauFrequency, setKhinhKhiCauFrequency] = useState(1)
  const [khinhKhiCauOnMissing, setKhinhKhiCauOnMissing] = useState('hybrid')
  const [supplierDeviceId, setSupplierDeviceId] = useState('')
  const [friendTab, setFriendTab] = useState('friends')
  const [friendSlot, setFriendSlot] = useState(1)
  const [useGemSkipCooldown, setUseGemSkipCooldown] = useState(false)
  const [maxSellPrice, setMaxSellPrice] = useState(false)
  const [gameOption, setGameOption] = useState(['sellItems', 'openChests', 'openGame'])
  const [speedMultiplierOverride, setSpeedMultiplierOverride] = useState(null)
  const [autoOption, setAutoOption] = useState([])
  const [createOpen, setCreateOpen] = useState(false)
  const [editingAuto, setEditingAuto] = useState(null)

  const [aiStatus, setAiStatus] = useState({ installed: false, status: 'idle', logs: [] })

  const [customCategories, setCustomCategories] = useState([])
  const [newCatModalOpen, setNewCatModalOpen] = useState(false)
  const [newCatName, setNewCatName] = useState('')

  const [profiles, setProfiles] = useState([])
  const [selectedProfileId, setSelectedProfileId] = useState(null)
  const [saveProfileModalOpen, setSaveProfileModalOpen] = useState(false)
  const [profileNameInput, setProfileNameInput] = useState('')
  const [savingProfile, setSavingProfile] = useState(false)
  const [hydrated, setHydrated] = useState(false)

  const fetchAiStatus = (prevStatus) => {
    axios.get('/api/ai-status').then(({ data }) => {
      setAiStatus(data)
      if (prevStatus === 'installing' && data.status === 'success') {
        notification.success({
          message: 'CÀI ĐẶT A.I THÀNH CÔNG',
          description: 'Môi trường AI OCR đã được thiết lập thành công. Các tính năng nâng kho đã sẵn sàng!',
          placement: 'bottomRight'
        })
      }
    }).catch(err => console.error('Lỗi khi lấy trạng thái AI:', err))
  }

  useEffect(() => {
    fetchAiStatus()
    axios.get('/api/customCategories')
      .then(({ data }) => setCustomCategories(data))
      .catch(err => console.error('Lỗi khi tải danh mục:', err))
    axios.get('/api/profiles')
      .then(({ data }) => setProfiles(Array.isArray(data) ? data : []))
      .catch(err => console.error('Lỗi khi tải danh sách profile:', err))
  }, [])

  useEffect(() => {
    let interval
    if (aiStatus.status === 'installing') {
      interval = setInterval(() => {
        fetchAiStatus('installing')
      }, 2000)
    }
    return () => {
      if (interval) clearInterval(interval)
    }
  }, [aiStatus.status])

  const handleInstallAi = () => {
    axios.post('/api/install-ai').then(() => {
      fetchAiStatus()
    }).catch(err => {
      alert(err.response?.data?.error || err.message)
    })
  }

  const applyConfig = (opts = {}, autoKey = '', speedOverride = null, optionsList = autoOption) => {
    if (opts.frequency !== undefined) setFrequency(opts.frequency)
    if (opts.quantity !== undefined) setQuantity(opts.quantity)
    if (opts.khoFrequency !== undefined) setKhoFrequency(opts.khoFrequency)
    if (opts.openGameFrequency !== undefined) setOpenGameFrequency(opts.openGameFrequency)
    if (opts.noRestartIfOpen !== undefined) setNoRestartIfOpen(Boolean(opts.noRestartIfOpen))
    if (opts.noRestartPeriodic !== undefined) setNoRestartPeriodic(Boolean(opts.noRestartPeriodic))
    if (opts.giaoHangCuFrequency !== undefined) setGiaoHangCuFrequency(opts.giaoHangCuFrequency)
    if (opts.giaoHangCuDailyFree !== undefined) setGiaoHangCuDailyFree(Boolean(opts.giaoHangCuDailyFree))
    if (opts.giaoHangCuDailyGem !== undefined) setGiaoHangCuDailyGem(Boolean(opts.giaoHangCuDailyGem))
    if (opts.giaoHangCuRegular !== undefined) setGiaoHangCuRegular(Boolean(opts.giaoHangCuRegular))
    if (opts.giaoHangCuDeleteInvalid !== undefined) setGiaoHangCuDeleteInvalid(Boolean(opts.giaoHangCuDeleteInvalid))
    if (opts.giaoHangCuReactivateGem !== undefined) setGiaoHangCuReactivateGem(Boolean(opts.giaoHangCuReactivateGem))
    if (ENABLE_ORDERS_BETA) {
      if (opts.giaoHangCuUseSupplier !== undefined) setGiaoHangCuUseSupplier(Boolean(opts.giaoHangCuUseSupplier))
      if (opts.deviceRole !== undefined) setDeviceRole(opts.deviceRole || 'normal')
    } else {
      setGiaoHangCuUseSupplier(false)
      setDeviceRole('normal')
    }
    if (opts.xeBoFrequency !== undefined) setXeBoFrequency(opts.xeBoFrequency || 1)
    if (opts.xeBoOnMissing !== undefined) setXeBoOnMissing(opts.xeBoOnMissing || 'hybrid')
    if (opts.khinhKhiCauFrequency !== undefined) setKhinhKhiCauFrequency(opts.khinhKhiCauFrequency || 1)
    if (opts.khinhKhiCauOnMissing !== undefined) setKhinhKhiCauOnMissing(opts.khinhKhiCauOnMissing || 'hybrid')
    if (opts.supplierDeviceId !== undefined) setSupplierDeviceId(opts.supplierDeviceId || '')
    if (opts.friendTab !== undefined) setFriendTab(opts.friendTab || 'friends')
    if (opts.friendSlot !== undefined) setFriendSlot(Number(opts.friendSlot) || 1)
    if (ENABLE_ORDERS_BETA && opts.useGemSkipCooldown !== undefined) setUseGemSkipCooldown(Boolean(opts.useGemSkipCooldown))
    setMaxSellPrice(Boolean(opts.maxSellPrice))

    const boolKeys = [
      'openGame',
      'openChests',
      'vongQuayHeFree',
      'sellItems',
      'removeItems',
      'kho1',
      'kho2',
      'sellOtherKho',
      'giaoHangCu',
      ...(ENABLE_ORDERS_BETA ? ['xeBo', 'khinhKhiCau'] : []),
    ]
    if (boolKeys.some((k) => k in opts)) {
      setGameOption(boolKeys.filter((k) => Boolean(opts[k])))
    }

    const nextSpeed = speedOverride !== undefined && speedOverride !== null
      ? speedOverride
      : (opts.speedMultiplierOverride ?? null)
    setSpeedMultiplierOverride(nextSpeed >= 1 ? nextSpeed : null)

    const targetAuto = autoKey || opts.runAuto || ''
    const matchedAuto = targetAuto ? optionsList.find((x) => x.key === targetAuto) : null
    if (matchedAuto) {
      const cat = matchedAuto.category || 'other'
      setSelectedAuto(targetAuto)
      setSelectedByCat({ [cat]: targetAuto })
      setActiveCatTab(cat)
    } else {
      setSelectedAuto('')
      setSelectedByCat({})
    }
  }

  useEffect(() => {
    setHydrated(false)
    axios.get(`/api/gameOptions?game=${selectedGame}`).then(({ data }) => {
      const sorted = data.map(normalizeCategory).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      setAutoOption(sorted)
      let restored = false
      try {
        const raw = localStorage.getItem(STORAGE_KEY)
        if (raw) {
          const saved = JSON.parse(raw)
          if (saved && (!saved.selectedGame || saved.selectedGame === selectedGame)) {
            applyConfig(saved.gameOptions || {}, saved.selectedAuto || '', saved.speedMultiplierOverride ?? null, sorted)
            restored = true
          }
        }
      } catch (e) {}
      if (!restored) {
        setSelectedByCat({})
        setSelectedAuto('')
        setActiveCatTab(sorted[0]?.category || 'tree')
      }
      setHydrated(true)
    })
  }, [selectedGame])

  const uniqueCats = useMemo(() => {
    const catsSet = new Set([
      'tree', 'vp', 'event', 'other',
      ...customCategories,
      ...autoOption.map(x => x.category || 'other')
    ])
    catsSet.delete('')
    const order = ['tree', 'vp', 'event', 'other']
    const sortedCats = Array.from(catsSet).sort((a, b) => {
      const idxA = order.indexOf(a)
      const idxB = order.indexOf(b)
      if (idxA !== -1 && idxB !== -1) return idxA - idxB
      if (idxA !== -1) return -1
      if (idxB !== -1) return 1
      return a.localeCompare(b)
    })
    return sortedCats
  }, [autoOption, customCategories])

  const handleCreateCategory = () => {
    if (!newCatName) return message.error('Category name cannot be empty')
    const cleanName = newCatName.toLowerCase().replace(/[^a-z0-9_-]/g, '').trim()
    if (!cleanName) return message.error('Invalid category name')
    if (uniqueCats.includes(cleanName)) {
        return message.error('Category already exists!')
    }
    axios.post('/api/customCategories', { category: cleanName })
      .then(({ data }) => {
        setCustomCategories(data.categories)
        setNewCatName('')
        setNewCatModalOpen(false)
        message.success(`Category "${cleanName.toUpperCase()}" created successfully!`)
      })
      .catch(err => {
        message.error('Failed to create category: ' + (err.response?.data?.error || err.message))
      })
  }

  const handleEditTab = (targetKey, action) => {
    if (action === 'add') {
      setNewCatModalOpen(true)
    }
  }

  const optionsByCat = useMemo(() => {
    const res = {}
    for (const cat of uniqueCats) {
      res[cat] = []
    }
    for (const it of autoOption) {
      const cat = it.category || 'other'
      if (res[cat]) res[cat].push(it)
    }
    return res
  }, [autoOption, uniqueCats])

  const toOption = (item) => ({
    value: item.key,
    label: item.name + (item.recommend ? ' (★)' : ''),
    disabled: item.disabled,
    order: item.order ?? 0,
  })

  // Common select props
  const commonSelectProps = {
    style: { width: '100%' },
    showSearch: true,
    allowClear: true,
    optionFilterProp: 'children',
    filterOption: (input, option) =>
      (option?.label ?? '').toLowerCase().includes(input.toLowerCase()),
    filterSort: (a, b) => (a?.order ?? 0) - (b?.order ?? 0),
  }

  const onChangeByCat = (cat) => (val) => {
    setSelectedByCat({ [cat]: val ?? null })
    setSelectedAuto(val || '')
  }

  const onSelectedGameOption = (value) => setGameOption(value)

  const buildGameOptions = () => {
    const opts = {
      runAuto: selectedAuto,
      openGame: gameOption.includes('openGame'),
      openChests: gameOption.includes('openChests'),
      vongQuayHeFree: gameOption.includes('vongQuayHeFree'),
      sellItems: gameOption.includes('sellItems'),
      maxSellPrice: Boolean(maxSellPrice),
      removeItems: gameOption.includes('removeItems'),
      kho1: gameOption.includes('kho1'),
      kho2: gameOption.includes('kho2'),
      sellOtherKho: gameOption.includes('sellOtherKho'),
      giaoHangCu: gameOption.includes('giaoHangCu'),
      giaoHangCuFrequency: giaoHangCuFrequency || 1,
      giaoHangCuDailyFree: giaoHangCuDailyFree,
      giaoHangCuDailyGem: giaoHangCuDailyGem,
      giaoHangCuRegular: giaoHangCuRegular,
      giaoHangCuDeleteInvalid: giaoHangCuDeleteInvalid,
      giaoHangCuReactivateGem: giaoHangCuReactivateGem,
      giaoHangCuUseSupplier: ENABLE_ORDERS_BETA ? Boolean(giaoHangCuUseSupplier) : false,
      deviceRole: ENABLE_ORDERS_BETA ? (deviceRole || 'normal') : 'normal',
      tradeEnabled: ENABLE_ORDERS_BETA ? (deviceRole === 'main' || Boolean(giaoHangCuUseSupplier)) : false,
      xeBo: ENABLE_ORDERS_BETA ? gameOption.includes('xeBo') : false,
      xeBoFrequency: xeBoFrequency || 1,
      xeBoOnMissing: xeBoOnMissing || 'hybrid',
      khinhKhiCau: ENABLE_ORDERS_BETA ? gameOption.includes('khinhKhiCau') : false,
      khinhKhiCauFrequency: khinhKhiCauFrequency || 1,
      khinhKhiCauOnMissing: khinhKhiCauOnMissing || 'hybrid',
      supplierDeviceId: supplierDeviceId || '',
      friendTab: friendTab || 'friends',
      friendSlot: friendSlot || 1,
      useGemSkipCooldown: ENABLE_ORDERS_BETA ? Boolean(useGemSkipCooldown) : false,
      frequency: frequency || 1,
      quantity: quantity || 1,
      khoFrequency: khoFrequency || 1, // Kẹp tần suất kho gửi xuống backend
      openGameFrequency: openGameFrequency || 50,
      noRestartIfOpen: noRestartIfOpen,
      noRestartPeriodic: noRestartPeriodic,
    }
    if (speedMultiplierOverride !== null && speedMultiplierOverride >= 1) {
      opts.speedMultiplierOverride = speedMultiplierOverride
    }
    return opts
  }

  useEffect(() => {
    if (!hydrated) return
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          selectedGame,
          selectedAuto,
          speedMultiplierOverride,
          gameOptions: buildGameOptions(),
        })
      )
    } catch (e) {}
  }, [
    hydrated,
    selectedGame,
    selectedAuto,
    gameOption,
    frequency,
    quantity,
    khoFrequency,
    openGameFrequency,
    noRestartIfOpen,
    noRestartPeriodic,
    giaoHangCuFrequency,
    giaoHangCuDailyFree,
    giaoHangCuDailyGem,
    giaoHangCuRegular,
    giaoHangCuDeleteInvalid,
    giaoHangCuReactivateGem,
    giaoHangCuUseSupplier,
    deviceRole,
    xeBoFrequency,
    xeBoOnMissing,
    khinhKhiCauFrequency,
    khinhKhiCauOnMissing,
    supplierDeviceId,
    friendTab,
    friendSlot,
    useGemSkipCooldown,
    maxSellPrice,
    speedMultiplierOverride,
  ])

  const handleSelectProfile = (profileId) => {
    setSelectedProfileId(profileId || null)
    if (!profileId) return
    const profile = profiles.find((p) => p.id === profileId)
    if (!profile) return

    applyConfig(
      profile.gameOptions || {},
      profile.selectedAuto || profile.gameOptions?.runAuto || '',
      profile.speedMultiplierOverride ?? null,
      autoOption
    )

    if (props.setSelectedDevices && Array.isArray(props.devicesOption) && Array.isArray(profile.deviceIds) && profile.deviceIds.length > 0) {
      const availableIds = new Set(props.devicesOption.filter((d) => !d.disabled).map((d) => d.value))
      const matched = profile.deviceIds.filter((id) => availableIds.has(id))
      if (matched.length > 0) {
        props.setSelectedDevices(matched)
      } else {
        message.info('Các thiết bị trong Profile hiện không rảnh/chưa kết nối; giữ nguyên lựa chọn thiết bị hiện tại.')
      }
    }
    message.success(`Đã nạp Profile "${profile.name}"`)
  }

  const openSaveProfileModal = () => {
    const existing = profiles.find((p) => p.id === selectedProfileId)
    setProfileNameInput(existing ? existing.name : '')
    setSaveProfileModalOpen(true)
  }

  const handleSaveProfile = async () => {
    const name = profileNameInput.trim()
    if (!name) return message.error('Vui lòng nhập tên Profile')
    setSavingProfile(true)
    try {
      const existing = profiles.find((p) => p.id === selectedProfileId)
      const { data } = await axios.post('/api/profiles', {
        id: existing && existing.name.toLowerCase() === name.toLowerCase() ? existing.id : undefined,
        name,
        selectedGame,
        selectedAuto,
        deviceIds: props.selectedDevices || [],
        gameOptions: buildGameOptions(),
        speedMultiplierOverride,
      })
      setProfiles(data.profiles || [])
      setSelectedProfileId(data.profile?.id || null)
      setSaveProfileModalOpen(false)
      message.success(`Đã lưu Profile "${name}"`)
    } catch (err) {
      message.error('Lưu Profile thất bại: ' + (err.response?.data?.error || err.message))
    } finally {
      setSavingProfile(false)
    }
  }

  const handleDeleteProfile = async () => {
    if (!selectedProfileId) return
    try {
      const { data } = await axios.delete(`/api/profiles/${encodeURIComponent(selectedProfileId)}`)
      setProfiles(data.profiles || [])
      setSelectedProfileId(null)
      message.success('Đã xóa Profile')
    } catch (err) {
      message.error('Xóa Profile thất bại: ' + (err.response?.data?.error || err.message))
    }
  }

  const runAuto = () => {
    props.runAuto(buildGameOptions())
  }

  // Define tabs for categories dynamically
  const items = useMemo(() => {
    return uniqueCats.map(cat => {
      const label = cat.toUpperCase()
      return {
        key: cat,
        label: label,
        closable: false,
        children: (
          <Select 
            {...commonSelectProps} 
            placeholder={`Select ${label} Logic...`} 
            options={(optionsByCat[cat] || []).map(toOption)} 
            value={selectedByCat[cat] || null} 
            onChange={onChangeByCat(cat)} 
          />
        )
      }
    })
  }, [uniqueCats, optionsByCat, selectedByCat])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <Flex justify="space-between" align="center" wrap="wrap" gap="small" style={{ marginBottom: 16 }}>
        <h3 style={{ margin: 0 }}>Game Control Dashboard</h3>
        <Space wrap size="small">
          <Select
            style={{ width: 220 }}
            allowClear
            placeholder="Chọn Profile đã lưu..."
            value={selectedProfileId}
            onChange={handleSelectProfile}
            options={profiles.map((p) => ({
              value: p.id,
              label: `${p.name} (${(p.deviceIds || []).length} máy${p.speedMultiplierOverride ? `, ${p.speedMultiplierOverride}x` : ''})`,
            }))}
          />
          <Button icon={<SaveOutlined />} onClick={openSaveProfileModal}>
            Lưu Profile
          </Button>
          <Popconfirm title="Xóa Profile đang chọn?" onConfirm={handleDeleteProfile} disabled={!selectedProfileId}>
            <Button danger icon={<DeleteOutlined />} disabled={!selectedProfileId} />
          </Popconfirm>
          <Button
            type="dashed"
            icon={<RocketOutlined />}
            disabled={profiles.length === 0}
            onClick={() => props.runBatchProfiles && props.runBatchProfiles(profiles)}
          >
            Chạy tất cả Profile
          </Button>
        </Space>
      </Flex>

      <Row style={{ flex: 1 }} gutter={[24, 24]}>
        {/* LEFT COLUMN: TASK SELECTION */}
        <Col xs={24} md={12}>
          <div style={{ marginBottom: 8, fontWeight: 500, color: '#666' }}>1. Select Task Category</div>
          <Tabs 
            activeKey={activeCatTab}
            onChange={setActiveCatTab}
            items={items} 
            type="editable-card" 
            hideAdd={false}
            onEdit={handleEditTab}
          />

          <div style={{ marginTop: 24 }}>
            <div style={{ marginBottom: 8, fontWeight: 500, color: '#666' }}>2. Execution Loop</div>
            <Flex gap="small">
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 12, marginBottom: 4 }}>Frequency</div>
                <InputNumber style={{ width: '100%' }} min={1} max={9999} value={frequency} onChange={setFrequency} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 12, marginBottom: 4 }}>Quantity</div>
                <InputNumber style={{ width: '100%' }} min={1} max={9999} value={quantity} onChange={setQuantity} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 12, marginBottom: 4 }}>Tốc độ riêng (1–3x)</div>
                <InputNumber
                  style={{ width: '100%' }}
                  min={1}
                  max={3}
                  step={0.1}
                  placeholder="Theo chung"
                  value={speedMultiplierOverride}
                  onChange={setSpeedMultiplierOverride}
                />
              </div>
            </Flex>
          </div>
        </Col>

        {/* RIGHT COLUMN: OPTIONS & ACTIONS */}
        <Col xs={24} md={12}>
          <div style={{ marginBottom: 8, fontWeight: 500, color: '#666' }}>3. Advanced Options</div>
          <Checkbox.Group style={{ width: '100%' }} onChange={onSelectedGameOption} value={gameOption}>
            <Row gutter={[8, 8]}>
              <Col span={12}><Checkbox value="openGame">Open Game</Checkbox></Col>
              <Col span={12}><Checkbox value="openChests">Open Chests</Checkbox></Col>
              <Col span={12}><Checkbox value="sellItems">Sell Items</Checkbox></Col>
              <Col span={12}><Checkbox value="removeItems">Remove Items</Checkbox></Col>
              <Col span={12}><Checkbox value="giaoHangCu">Giao Hàng Cú</Checkbox></Col>
              <Col span={12}><Checkbox value="vongQuayHeFree">Vòng Quay Chú Hề FREE</Checkbox></Col>
              <Col span={12}>
                <Checkbox value="xeBo" disabled={!ENABLE_ORDERS_BETA}>
                  Xe bò (Đang phát triển)
                </Checkbox>
              </Col>
              <Col span={12}>
                <Checkbox value="khinhKhiCau" disabled={!ENABLE_ORDERS_BETA}>
                  Khinh khí cầu (Đang phát triển)
                </Checkbox>
              </Col>
              <Col span={24}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, opacity: ENABLE_ORDERS_BETA ? 1 : 0.6 }}>
                  <span style={{ fontSize: 13 }}>Vai trò máy:</span>
                  <Select
                    style={{ flex: 1 }}
                    size="small"
                    disabled={!ENABLE_ORDERS_BETA}
                    value={ENABLE_ORDERS_BETA ? deviceRole : 'normal'}
                    onChange={setDeviceRole}
                    options={[
                      { value: 'normal', label: ENABLE_ORDERS_BETA ? 'Bình thường' : 'Bình thường (Đang phát triển)' },
                      { value: 'main', label: 'Acc chạy (nhờ cấp đồ)' },
                      { value: 'supplier', label: 'Acc cung cấp vật phẩm' },
                    ]}
                  />
                </div>
              </Col>
              <Col span={24}><Divider style={{ margin: '8px 0' }} /></Col>
              <Col span={24}><Checkbox value="kho1" disabled={!aiStatus.installed}>Auto nâng kho 1 (Beta)</Checkbox></Col>
              <Col span={24}><Checkbox value="kho2" disabled={!aiStatus.installed}>Auto nâng kho 2 (Beta)</Checkbox></Col>
              {!aiStatus.installed && (
                <Col span={24} style={{ color: '#ff4d4f', fontSize: 13, marginTop: 8, marginBottom: 8, background: '#fff1f0', border: '1px solid #ffccc7', padding: '12px', borderRadius: '6px' }}>
                  <div style={{ fontWeight: 500, marginBottom: 8 }}>⚠️ Tính năng nâng kho yêu cầu cài đặt mô hình A.I OCR(Máy cần  tầm 1GB ổ đĩa trống).</div>
                  {aiStatus.status === 'installing' ? (
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', color: '#1890ff' }}>
                        <span className="anticon-spin"><SyncOutlined spin /></span>
                        <span>Đang tải và thiết lập môi trường A.I... Vui lòng đợi (5-15 phút)</span>
                      </div>
                      <div style={{ background: '#1e1e1e', color: '#a9b7c6', padding: '10px', borderRadius: '4px', maxHeight: '180px', overflowY: 'auto', fontFamily: 'Consolas, monospace', fontSize: '11px', whiteSpace: 'pre-wrap', border: '1px solid #323232' }}>
                        {aiStatus.logs.length === 0 ? "Đang khởi tạo trình cài đặt..." : aiStatus.logs.join('')}
                      </div>
                    </div>
                  ) : (
                    <div>
                      <Button type="primary" danger size="small" onClick={handleInstallAi}>
                        Cài đặt A.I ngay
                      </Button>
                      {aiStatus.status === 'failed' && (
                        <span style={{ marginLeft: 8, color: '#ff4d4f', fontWeight: 'bold' }}>❌ Cài đặt thất bại. Vui lòng thử lại.</span>
                      )}
                    </div>
                  )}
                </Col>
              )}
              {gameOption.includes('kho1') && !gameOption.includes('kho2') && (
                <Col span={24} style={{ paddingLeft: 24, marginTop: -4 }}>
                  <Checkbox value="sellOtherKho" style={{ color: '#eb2f96' }}> Bán vp nâng cấp Kho 2 (Đá, Sơn Vàng, Đinh - 20 lần mỗi món)</Checkbox>
                </Col>
              )}
              {gameOption.includes('kho2') && !gameOption.includes('kho1') && (
                <Col span={24} style={{ paddingLeft: 24, marginTop: -4 }}>
                  <Checkbox value="sellOtherKho" style={{ color: '#eb2f96' }}> Bán vp nâng cấp Kho 1 (Gạch, Sơn Đỏ, Gỗ - 20 lần mỗi món)</Checkbox>
                </Col>
              )}
              <Col span={24}>
                <div style={{ display: 'flex', alignItems: 'center', marginTop: 4, opacity: (gameOption.includes('kho1') || gameOption.includes('kho2')) ? 1 : 0.5 }}>
                  <span style={{ marginRight: 8, fontSize: 13 }}>Kiểm tra Nâng Kho định kỳ sau mỗi: </span>
                  <InputNumber min={1} max={9999} value={khoFrequency} onChange={setKhoFrequency} disabled={!(gameOption.includes('kho1') || gameOption.includes('kho2'))} />
                  <span style={{ marginLeft: 8, fontSize: 13 }}>lần lặp.</span>
                </div>
              </Col>
            </Row>
          </Checkbox.Group>

          {(gameOption.includes('sellItems') || gameOption.includes('kho1') || gameOption.includes('kho2')) && (
            <Row gutter={[8, 8]} style={{ marginTop: 12, paddingLeft: 12, borderLeft: '2px solid #faad14' }}>
              <Col span={24}>
                <Checkbox checked={maxSellPrice} onChange={e => setMaxSellPrice(e.target.checked)}>
                  Tăng max giá bán (đè giữ nút + giá bán trước khi bán)
                </Checkbox>
              </Col>
            </Row>
          )}

          {gameOption.includes('openGame') && (
            <Row gutter={[8, 8]} style={{ marginTop: 12 }}>
              <Col span={24}>
                <Checkbox checked={noRestartIfOpen} onChange={e => setNoRestartIfOpen(e.target.checked)}>
                  Không khởi động lại nếu game đã mở sẵn khi bắt đầu chạy
                </Checkbox>
              </Col>
              <Col span={24}>
                <Checkbox checked={noRestartPeriodic} onChange={e => setNoRestartPeriodic(e.target.checked)}>
                  Không khởi động lại ở chu kỳ định kỳ (nếu game vẫn đang hoạt động)
                </Checkbox>
              </Col>
              <Col span={24}>
                <div style={{ display: 'flex', alignItems: 'center', marginTop: 4 }}>
                  <span style={{ marginRight: 8, fontSize: 13 }}>Tự động kiểm tra/mở lại game sau mỗi: </span>
                  <InputNumber min={1} max={9999} value={openGameFrequency} onChange={setOpenGameFrequency} />
                  <span style={{ marginLeft: 8, fontSize: 13 }}>lần lặp.</span>
                </div>
              </Col>
            </Row>
          )}

          {gameOption.includes('giaoHangCu') && (
            <Row gutter={[8, 8]} style={{ marginTop: 12, paddingLeft: 12, borderLeft: '2px solid #1890ff' }}>
              <Col span={24}>
                <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ marginRight: 8, fontSize: 13 }}>Kiểm tra Giao Hàng Cú sau mỗi: </span>
                  <InputNumber min={1} max={9999} value={giaoHangCuFrequency} onChange={setGiaoHangCuFrequency} />
                  <span style={{ marginLeft: 8, fontSize: 13 }}>lần lặp.</span>
                </div>
              </Col>
              <Col span={24}>
                <Checkbox checked={giaoHangCuDailyFree} onChange={e => setGiaoHangCuDailyFree(e.target.checked)}>
                  Giao đơn hàng hằng ngày (Free)
                </Checkbox>
              </Col>
              <Col span={24}>
                <Checkbox checked={giaoHangCuDailyGem} onChange={e => setGiaoHangCuDailyGem(e.target.checked)}>
                  Giao đơn hàng hằng ngày (Kim cương)
                </Checkbox>
              </Col>
              <Col span={24}>
                <Checkbox checked={giaoHangCuRegular} onChange={e => setGiaoHangCuRegular(e.target.checked)}>
                  Giao đơn thường đã đủ điều kiện
                </Checkbox>
              </Col>
              <Col span={24}>
                <Checkbox checked={giaoHangCuDeleteInvalid} onChange={e => setGiaoHangCuDeleteInvalid(e.target.checked)}>
                  Hủy đơn thường không đủ điều kiện
                </Checkbox>
              </Col>
              <Col span={24}>
                <Checkbox checked={giaoHangCuReactivateGem} onChange={e => setGiaoHangCuReactivateGem(e.target.checked)}>
                  Dùng kim cương kích hoạt lại đơn hàng thường đang chờ
                </Checkbox>
              </Col>
              <Col span={24}>
                <Checkbox
                  checked={ENABLE_ORDERS_BETA ? giaoHangCuUseSupplier : false}
                  disabled={!ENABLE_ORDERS_BETA}
                  onChange={e => setGiaoHangCuUseSupplier(e.target.checked)}
                >
                  Nhờ Acc cung cấp vật phẩm khi đơn thường thiếu{ENABLE_ORDERS_BETA ? '' : ' (Đang phát triển)'}
                </Checkbox>
              </Col>
            </Row>
          )}

          {ENABLE_ORDERS_BETA && (gameOption.includes('xeBo') || gameOption.includes('khinhKhiCau')) && (
            <Row gutter={[8, 8]} style={{ marginTop: 12, paddingLeft: 12, borderLeft: '2px solid #52c41a' }}>
              {gameOption.includes('xeBo') && (
                <>
                  <Col span={24}>
                    <Space size="small" wrap>
                      <span style={{ fontSize: 13 }}>Xe bò mỗi:</span>
                      <InputNumber size="small" min={1} max={9999} value={xeBoFrequency} onChange={setXeBoFrequency} />
                      <span style={{ fontSize: 13 }}>vòng · Thiếu đồ:</span>
                      <Select
                        size="small"
                        style={{ width: 140 }}
                        value={xeBoOnMissing}
                        onChange={setXeBoOnMissing}
                        options={[
                          { value: 'hybrid', label: 'Hybrid (ưu tiên cấp → hủy)' },
                          { value: 'cancel', label: 'Hủy chuyến ngay' },
                          { value: 'skip', label: 'Bỏ qua chờ sau' },
                        ]}
                      />
                    </Space>
                  </Col>
                </>
              )}
              {gameOption.includes('khinhKhiCau') && (
                <Col span={24}>
                  <Space size="small" wrap>
                    <span style={{ fontSize: 13 }}>Khinh khí cầu mỗi:</span>
                    <InputNumber size="small" min={1} max={9999} value={khinhKhiCauFrequency} onChange={setKhinhKhiCauFrequency} />
                    <span style={{ fontSize: 13 }}>vòng · Thiếu đồ:</span>
                    <Select
                      size="small"
                      style={{ width: 140 }}
                      value={khinhKhiCauOnMissing}
                      onChange={setKhinhKhiCauOnMissing}
                      options={[
                        { value: 'hybrid', label: 'Hybrid (ưu tiên cấp → hủy)' },
                        { value: 'cancel', label: 'Hủy chuyến ngay' },
                        { value: 'skip', label: 'Bỏ qua chờ sau' },
                      ]}
                    />
                  </Space>
                </Col>
              )}
              <Col span={24}>
                <Checkbox checked={useGemSkipCooldown} onChange={e => setUseGemSkipCooldown(e.target.checked)}>
                  Dùng KC bỏ qua thời gian hồi chuyến (mặc định tắt)
                </Checkbox>
              </Col>
            </Row>
          )}

          {ENABLE_ORDERS_BETA && (deviceRole === 'main' || giaoHangCuUseSupplier) && (
            <Row gutter={[8, 8]} style={{ marginTop: 12, paddingLeft: 12, borderLeft: '2px solid #722ed1' }}>
              <Col span={24}>
                <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 4 }}>Cấu hình Acc cung cấp vật phẩm</div>
                <Space size="small" wrap>
                  <Select
                    size="small"
                    style={{ width: 210 }}
                    allowClear
                    placeholder="Chọn ID máy cung cấp..."
                    value={supplierDeviceId || undefined}
                    onChange={(v) => setSupplierDeviceId(v || '')}
                    options={(props.devicesOption || []).map((d) => ({ value: d.value, label: d.label || d.value }))}
                  />
                  <Select
                    size="small"
                    style={{ width: 115 }}
                    value={friendTab}
                    onChange={setFriendTab}
                    options={[
                      { value: 'friends', label: 'BẠN BÈ' },
                      { value: 'facebook', label: 'FACEBOOK' },
                    ]}
                  />
                  <span style={{ fontSize: 13 }}>Ô số:</span>
                  <InputNumber size="small" min={1} max={5} value={friendSlot} onChange={(v) => setFriendSlot(v || 1)} style={{ width: 60 }} />
                </Space>
              </Col>
            </Row>
          )}

          <div style={{ marginTop: 32 }}>
            <Button type="primary" block size="large" icon={<PlayCircleOutlined />} onClick={runAuto} disabled={(!ENABLE_ORDERS_BETA || deviceRole !== 'supplier') && !selectedAuto} style={{ height: 48, fontSize: 16, marginBottom: 16 }}>
              {ENABLE_ORDERS_BETA && deviceRole === 'supplier' ? 'CHẠY TRỰC CẤP ĐỒ (ACC CUNG CẤP)' : 'CHẠY AUTO'}
            </Button>
            <Flex gap="small">
              <Button block icon={<PlusOutlined />} onClick={() => { setEditingAuto(null); setCreateOpen(true); }}>
                TẠO AUTO MỚI
              </Button>
              <Button block icon={<EditOutlined />} onClick={async () => {
                if (!selectedAuto) return alert('Select a logic first');
                try {
                  const r = await axios.get(`/api/readAuto?key=${selectedAuto}`);
                  setEditingAuto(r.data);
                  setCreateOpen(true);
                } catch (e) { alert(e.message); }
              }} disabled={!selectedAuto}>
                EDIT AUTO
              </Button>
            </Flex>
          </div>
        </Col>
      </Row>

      <CreateAutoModal
        open={createOpen}
        editingAuto={editingAuto}
        categories={uniqueCats}
        onClose={(refresh) => {
          setCreateOpen(false);
          setEditingAuto(null);
          if (refresh) axios.get(`/api/gameOptions?game=${selectedGame}`).then(({ data }) => {
            const sorted = data.map(normalizeCategory).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
            setAutoOption(sorted);
          })
        }}
        selectedGame={selectedGame}
      />

      <Modal
        title="Thêm nhóm mới (Task Category)"
        open={newCatModalOpen}
        onOk={handleCreateCategory}
        onCancel={() => { setNewCatName(''); setNewCatModalOpen(false); }}
        okText="Thêm"
        cancelText="Hủy"
      >
        <Input 
          placeholder="Nhập tên nhóm mới (ví dụ: bo, mini, sk)" 
          value={newCatName} 
          onChange={e => setNewCatName(e.target.value)} 
          style={{ marginTop: '16px' }}
        />
      </Modal>

      <Modal
        title="Lưu cấu hình thành Profile"
        open={saveProfileModalOpen}
        onOk={handleSaveProfile}
        confirmLoading={savingProfile}
        onCancel={() => setSaveProfileModalOpen(false)}
        okText="Lưu"
        cancelText="Hủy"
      >
        <div style={{ marginTop: 12 }}>
          <div style={{ marginBottom: 6, fontWeight: 500 }}>Tên Profile</div>
          <Input
            placeholder="Ví dụ: Acc chính cày đêm"
            value={profileNameInput}
            onChange={(e) => setProfileNameInput(e.target.value)}
            onPressEnter={handleSaveProfile}
          />
          <div style={{ marginTop: 8, fontSize: 12, color: '#888' }}>
            Thiết bị sẽ lưu kèm ({(props.selectedDevices || []).length}): {(props.selectedDevices || []).join(', ') || 'Chưa chọn'}
            {speedMultiplierOverride ? ` | Tốc độ riêng: ${speedMultiplierOverride}x` : ''}
          </div>
        </div>
      </Modal>
    </div>
  )
}

export default React.memo(SkyGarden)
