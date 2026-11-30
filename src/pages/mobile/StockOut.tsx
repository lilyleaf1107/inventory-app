import { useState, useCallback, useMemo, useEffect, useRef } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  ArrowUpFromLine,
  MapPin,
  ArrowLeft,
  Package,
  ImagePlus,
  ScanLine,
  Camera,
  X,
  Zap,
  Truck,
  Store,
  Check,
  Plus,
  Minus,
  Trash2,
  ShoppingCart,
  ClipboardList,
  RefreshCcw,
  Tag,
  Send,
  Boxes,
  AlertTriangle,
} from 'lucide-react'
import { supabase, getProductImageUrl } from '@/lib/supabase'
import { useAuthStore } from '@/store/auth'
import { useBarcodeGun } from '@/hooks/useBarcodeGun'
import { getSettings } from '@/lib/settings'
import type { Product, Location, Inventory, ProductBundle } from '@/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardContent } from '@/components/ui/card'
import ProductPicker from '@/components/ProductPicker'
import Scanner from '@/components/Scanner'

type ShipMode = 'online' | 'offline'
interface OutboundLineItem {
  lineId: string
  product: Product
  locationId: string
  locationLabel: string
  locationAvailable: number
  quantity: number
  unit: string
  scanMode: boolean
}
const uid = () => Math.random().toString(36).slice(2, 9)

export default function MobileStockOut() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { user } = useAuthStore()

  const [searchParams] = useSearchParams()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [scannerOpen, setScannerOpen] = useState(false)
  const [scannerMode, setScannerMode] = useState<'product' | 'tracking'>('product')

  // 首页扫码出库入口：?scan=1 → 开扫码器（扫产品）
  useEffect(() => {
    if (searchParams.get('scan') === '1') {
      setScannerMode('product')
      setScannerOpen(true)
    }
  }, [searchParams])

  // ==== 订单级 ====
  const [shipMode, setShipMode] = useState<ShipMode>('online')
  const [trackingNo, setTrackingNo] = useState('')
  const [trackingBound, setTrackingBound] = useState(false)
  const [offlineNote, setOfflineNote] = useState('')
  const [remark, setRemark] = useState('')
  const [operatorName, setOperatorName] = useState('')
  const trackingInputRef = useRef<HTMLInputElement>(null)
  const bindTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 重复出库警告：顶部居中大红色横幅（toast 太小注意不到）
  const [dupWarning, setDupWarning] = useState<{ no: string; date: string } | null>(null)
  const dupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 检查最近 7 天是否已有相同单号出库
  const checkDuplicateTracking = useCallback(async (no: string): Promise<string | null> => {
    const since = new Date()
    since.setDate(since.getDate() - 7)
    const { data, error } = await supabase
      .from('stock_moves')
      .select('created_at')
      .eq('move_type', 'out')
      .eq('tracking_no', no)
      .gte('created_at', since.toISOString())
      .order('created_at', { ascending: false })
      .limit(1)
    if (error) return null
    if (!data || data.length === 0) return null
    const d = new Date((data[0] as any).created_at)
    return `${d.getMonth() + 1}月${d.getDate()}日`
  }, [])

  const showDupWarning = useCallback((no: string, date: string) => {
    setDupWarning({ no, date })
    if (dupTimerRef.current) clearTimeout(dupTimerRef.current)
    dupTimerRef.current = setTimeout(() => setDupWarning(null), 10000)
  }, [])

  // 统一绑定单号：校验长度（≥10位字母数字），通过后绑定并查重复
  const bindTracking = useCallback((raw: string): boolean => {
    const v = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
    if (!v) { toast.warning('请输入单号'); return false }
    if (!/^[A-Za-z0-9]+$/.test(v)) { toast.warning('单号只能是字母和数字'); return false }
    if (v.length < 10) { toast.warning('单号长度不足（需≥10位）'); return false }
    setTrackingNo(v)
    setTrackingBound(true)
    toast.success(`✅ 已绑定：${v}`)
    checkDuplicateTracking(v).then((date) => { if (date) showDupWarning(v, date) })
    return true
  }, [checkDuplicateTracking, showDupWarning])

  // 在线模式未绑定时自动聚焦单号输入框（PDA蓝牙扫码枪直接扫入）
  useEffect(() => {
    if (shipMode === 'online' && !trackingBound) {
      const t = setTimeout(() => trackingInputRef.current?.focus(), 100)
      return () => clearTimeout(t)
    }
  }, [shipMode, trackingBound])

  // ==== 当前加产品阶段 ====
  const [activeProduct, setActiveProduct] = useState<Product | null>(null)
  const [activeLocationId, setActiveLocationId] = useState('')
  const [activeLocSearch, setActiveLocSearch] = useState('')
  const [activeQuantity, setActiveQuantity] = useState('1')
  const [quickMode, setQuickMode] = useState(false)

  // ==== 清单 ====
  const [lines, setLines] = useState<OutboundLineItem[]>([])
  const [submitting, setSubmitting] = useState(false)

  // ==== 组合选择 ====
  const [bundlePickerOpen, setBundlePickerOpen] = useState(false)
  const { data: bundleList = [] } = useQuery({
    queryKey: ['product-bundles'],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('product_bundles')
        .select(`
          *,
          product_bundle_items (
            id, bundle_id, product_id, quantity,
            product:products ( id, name, sku, barcode, unit, image_path, track_qty )
          )
        `)
        .order('created_at', { ascending: false })
      if (error) throw error
      return data as (ProductBundle & {
        product_bundle_items: { product: Product; quantity: number; product_id: string }[]
      })[]
    },
  })

  // ============================================================
  // 查产品（barcode/sku 双匹配）
  // ============================================================
  const resolveProductByCode = useCallback(async (code: string): Promise<Product | null> => {
    const clean = code.trim()
    if (!clean) return null
    const cached = queryClient.getQueryData<Product[]>(['products', ''])
    const localMatch = cached?.find((p) => p.barcode === clean || p.sku === clean)
    if (localMatch) return localMatch
    const { data, error } = await supabase
      .from('products')
      .select('*')
      .or(`barcode.eq.${clean},sku.eq.${clean}`)
      .maybeSingle()
    if (error) { console.error('[resolveProductByCode]', error); throw error }
    return (data as Product) || null
  }, [queryClient])

  // ============================================================
  // 当前产品库存分布
  // ============================================================
  const { data: inventoryList, isLoading: invLoading } = useQuery({
    queryKey: ['product-inventory', activeProduct?.id],
    enabled: !!activeProduct,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('inventory')
        .select(`
          *,
          location:locations (
            id, code, description,
            warehouse:warehouses (id, name, code)
          )
        `)
        .eq('product_id', activeProduct!.id)
        .order('updated_at', { ascending: false })
      if (error) throw error
      return data as (Inventory & {
        location: Location & { warehouse: { id: string; name: string; code: string } }
      })[]
    },
  })

  // 不记数量(track_qty=false)的产品可能没有库存记录，查所有库位供选择
  const { data: allLocations } = useQuery({
    queryKey: ['all-locations-stockout'],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('locations')
        .select(`id, code, description, warehouse:warehouses (id, name, code)`)
        .order('code')
      if (error) throw error
      return data as any[]
    },
  })

  const activeTrackQty = (activeProduct as any)?.track_qty !== false

  // 库位列表：追踪产品用有库存的库位，不记数量产品用全部库位
  const locationList = useMemo(() => {
    if (!activeProduct) return []
    if (activeTrackQty) return inventoryList || []
    return (allLocations || []).map((loc) => ({
      id: `loc-${loc.id}`,
      location_id: loc.id,
      quantity: 0,
      location: loc,
    }))
  }, [activeProduct, activeTrackQty, inventoryList, allLocations])

  const activeTotalStock = useMemo(
    () => inventoryList?.reduce((s, i) => s + Number(i.quantity), 0) || 0,
    [inventoryList],
  )
  const activeLocationQty = useMemo(
    () => inventoryList?.find((i) => i.location_id === activeLocationId) ? Number((inventoryList?.find((i) => i.location_id === activeLocationId) as any)?.quantity || 0) : 0,
    [inventoryList, activeLocationId],
  )
  useEffect(() => {
    if (locationList.length > 0 && !activeLocationId) setActiveLocationId(locationList[0].location_id)
    if (locationList.length === 0) setActiveLocationId('')
  }, [locationList, activeLocationId])

  // ============================================================
  // 加入清单
  // ============================================================
  const addProductToLines = useCallback(async (
    product: Product,
    opts?: { qty?: number; scanMode?: boolean; preferFirstLocation?: boolean; locationId?: string },
  ) => {
    const qty = opts?.qty ?? 1
    const scanMode = opts?.scanMode ?? true
    const preferFirst = opts?.preferFirstLocation ?? true

    let invList = inventoryList
    if (activeProduct?.id !== product.id || !invList) {
      const { data, error } = await supabase
        .from('inventory')
        .select(`*, location:locations ( id, code, warehouse:warehouses (id, name, code) )`)
        .eq('product_id', product.id)
        .order('updated_at', { ascending: false })
      if (error) throw error
      invList = data as any[]
    }
    const trackQty = (product as any).track_qty !== false
    if (!invList || invList.length === 0) {
      if (trackQty) {
        toast.warning(`「${product.name}」无可用库存`)
        return
      }
      // 不记数量产品：无库存记录也允许出库，查第一个库位
      const { data: locs, error: locErr } = await supabase
        .from('locations')
        .select(`id, code, warehouse:warehouses (id, name, code)`)
        .order('code')
        .limit(1)
      if (locErr || !locs || locs.length === 0) {
        toast.warning(`「${product.name}」无可用库位`)
        return
      }
      const loc0 = locs[0] as any
      invList = [{ location_id: loc0.id, quantity: 0, location: loc0 }] as any
    }
    if (!invList || invList.length === 0) return
    let target: any
    if (!preferFirst && opts?.locationId) target = invList.find((i: any) => i.location_id === opts.locationId)
    if (!target) target = invList[0]
    const loc = target.location
    const locLabel = `${loc?.warehouse?.code || ''} / ${loc?.code || '库位'}`

    setLines((prev) => {
      const trackQty = (product as any).track_qty !== false
      const found = prev.find((l) => l.product.id === product.id && l.locationId === target.location_id)
      if (found) {
        const newQty = found.quantity + qty
        if (trackQty && newQty > Number(target.quantity)) {
          toast.warning(`「${product.name}」在 ${locLabel} 仅 ${target.quantity} 件，已取最大`)
        }
        return prev.map((l) =>
          l.lineId === found.lineId ? { ...l, quantity: trackQty ? Math.min(newQty, Number(target.quantity)) : newQty } : l,
        )
      }
      const realQty = trackQty ? Math.min(qty, Number(target.quantity)) : qty
      if (trackQty && realQty < qty) toast.warning(`「${product.name}」在 ${locLabel} 仅 ${target.quantity} 件，已自动限制`)
      return [
        ...prev,
        {
          lineId: uid(),
          product,
          locationId: target.location_id,
          locationLabel: locLabel,
          locationAvailable: Number(target.quantity),
          quantity: realQty,
          unit: product.unit || '件',
          scanMode,
        },
      ]
    })
    toast.success(`已加入：${product.name} × ${qty}`, { duration: 1500 })
  }, [inventoryList, activeProduct?.id])

  // ============================================================
  // 组合：把组合内所有产品一次性加入清单
  // ============================================================
  const expandBundleToLines = useCallback(async (bundle: ProductBundle & {
    product_bundle_items: { product: Product; quantity: number; product_id: string }[]
  }) => {
    if (!bundle.product_bundle_items || bundle.product_bundle_items.length === 0) {
      toast.warning(`组合「${bundle.name}」没有产品`)
      return
    }
    for (const item of bundle.product_bundle_items) {
      await addProductToLines(item.product, { qty: item.quantity, scanMode: true, preferFirstLocation: true })
    }
    toast.success(`📦 组合「${bundle.name}」已展开`, { duration: 2500 })
  }, [addProductToLines])

  // ============================================================
  // 扫产品码 → 加入清单
  // ============================================================
  // submitOutbound 在后面定义，用 ref 避免 TDZ
  const submitOutboundRef = useRef<() => Promise<void>>(async () => {})

  // 扫产品码；扫不到 → 兜底视为快递单号自动绑定（不用先切模式/选框）
  const findProductByBarcode = useCallback(async (barcode: string) => {
    const code = barcode.trim()
    const { submitCode, clearCode } = getSettings()

    // 提交码：直接提交出库
    if (submitCode && code === submitCode) {
      if (lines.length === 0) {
        toast.warning('清单为空，无需提交')
        return
      }
      await submitOutboundRef.current()
      return
    }
    // 清空码：清空清单
    if (clearCode && code === clearCode) {
      if (lines.length === 0) return
      setLines([])
      setTrackingNo('')
      setTrackingBound(false)
      toast.success('已清空出库清单')
      return
    }

    // 组合码：匹配组合编码 → 一次性展开加入清单
    const matchedBundle = bundleList.find((b) => b.code === code)
    if (matchedBundle) {
      await expandBundleToLines(matchedBundle)
      return
    }

    try {
      const p = await resolveProductByCode(code)
      if (!p) {
        // 当单号处理：4位纯数字是产品码但没查到产品，也提示异常
        if (bindTracking(code)) {
          setShipMode('online')
        }
        return
      }
      setActiveProduct(p)
      setActiveQuantity('1')
      await addProductToLines(p, { scanMode: true, preferFirstLocation: true })
    } catch (err: any) {
      toast.error(err.message || '识别失败')
    }
  }, [resolveProductByCode, addProductToLines, expandBundleToLines, bundleList, lines])

  // PDA蓝牙扫码枪：全局监听（输入框聚焦时由输入框自身处理）
  useBarcodeGun({
    onScan: (code) => {
      const ae = document.activeElement as HTMLElement | null
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) return
      findProductByBarcode(code.trim())
    },
  })

  // 相机扫码回调（产品或单号）
  const handleScannerResult = useCallback(async (code: string) => {
    setScannerOpen(false)
    const v = code.trim()
    // 只允许字母数字
    if (!/^[A-Za-z0-9]+$/.test(v)) { toast.warning('扫码内容异常，请重扫'); return }
    if (scannerMode === 'tracking') {
      // 4位纯数字 → 其实是产品码，当作产品处理
      if (v.length === 4 && /^\d+$/.test(v)) {
        toast('识别为产品码，加入清单')
        await findProductByBarcode(v)
        return
      }
      // 快递单号需≥10位（bindTracking 内部会校验长度并提示）
      bindTracking(v)
      return
    }
    // product
    await findProductByBarcode(v)
    // quick mode：连续扫
    if (quickMode) setTimeout(() => setScannerOpen(true), 300)
  }, [scannerMode, quickMode, findProductByBarcode])

  // 清单操作
  const updateLineQty = (lineId: string, newQty: number) => {
    setLines((prev) =>
      prev.map((l) => {
        if (l.lineId !== lineId) return l
        const v = Math.max(1, Math.floor(newQty || 1))
        const trackQty = (l.product as any).track_qty !== false
        if (trackQty && v > l.locationAvailable) {
          toast.warning(`「${l.product.name}」库位仅 ${l.locationAvailable}`)
          return { ...l, quantity: l.locationAvailable }
        }
        return { ...l, quantity: v }
      }),
    )
  }
  const removeLine = (lineId: string) => setLines((prev) => prev.filter((l) => l.lineId !== lineId))
  const clearLines = () => {
    if (lines.length === 0) return
    if (!confirm('清空出库清单？')) return
    setLines([])
  }
  const linesSummary = useMemo(() => ({
    totalQty: lines.reduce((s, l) => s + l.quantity, 0),
    skuCount: new Set(lines.map((l) => l.product.id)).size,
  }), [lines])

  const shipModeValid = shipMode === 'offline' ? true : (trackingBound ? !!trackingNo.trim() : true)

  // ============================================================
  // 提交批量出库
  // ============================================================
  const submitOutbound = useCallback(async () => {
    if (lines.length === 0) { toast.warning('清单为空'); return }
    if (!shipModeValid) { toast.warning('单号校验失败'); return }
    for (const l of lines) {
      const trackQty = (l.product as any).track_qty !== false
      if (trackQty && l.quantity > l.locationAvailable) {
        toast.error(`「${l.product.name}」在 ${l.locationLabel} 库存仅剩 ${l.locationAvailable}`)
        return
      }
    }
    const finalRemark = [
      shipMode === 'offline' ? `线下交易${offlineNote.trim() ? ' · ' + offlineNote.trim() : ''}` : '',
      quickMode ? '快速出库模式' : '',
      remark.trim(),
    ].filter(Boolean).join(' · ')
    // 只有确认是单号格式（字母数字且≥10位，参考常见快递：极兔/中通/韵达/邮政/圆通/德邦/申通均为13-15位）才保存
    const trackingValid = shipMode === 'online' && /^[A-Za-z0-9]{10,}$/.test(trackingNo.trim())
    const finalTrackingNo = trackingValid ? trackingNo.trim() : null
    const finalIsOffline = shipMode === 'offline'
    const finalOperatorName = operatorName.trim() || null

    setSubmitting(true)
    let successCount = 0
    let failReason = ''
    try {
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i]
        const trackQty = (l.product as any).track_qty !== false
        if (trackQty && l.quantity > l.locationAvailable) {
          failReason = `「${l.product.name}」在 ${l.locationLabel} 库存仅剩 ${l.locationAvailable}`
          toast.error(failReason)
          return
        }
        const { error } = await supabase.rpc('stock_out', {
          p_product_id: l.product.id,
          p_location_id: trackQty ? l.locationId : (l.locationId || null),
          p_quantity: l.quantity,
          p_batch_no: null,
          p_scan_mode: l.scanMode ? 'scan' : 'manual',
          p_remark: finalRemark || null,
          p_operator_id: user?.id || null,
          p_tracking_no: finalTrackingNo,
          p_is_offline: finalIsOffline,
          p_operator_name: finalOperatorName,
        })
        if (error) { failReason = `第${i + 1}项「${l.product.name}」失败：${error.message}`; throw error }
        successCount++
      }
      const tag = shipMode === 'offline' ? '线下交易' : `单号 ${finalTrackingNo || '（无）'}`
      toast.success(`✅ 批量出库成功：${linesSummary.skuCount}种/${linesSummary.totalQty}件（${tag}）`, { duration: 3000 })
      queryClient.invalidateQueries({ queryKey: ['inventory'] })
      queryClient.invalidateQueries({ queryKey: ['product-inventory'] })
      queryClient.invalidateQueries({ queryKey: ['stock-moves-v2'] })
      // 需求3：提交成功后清空状态，保留出库人
      setLines([])
      setActiveProduct(null)
      setActiveLocationId('')
      setActiveQuantity('1')
      setShipMode('online')
      setTrackingNo('')
      setTrackingBound(false)
      setOfflineNote('')
      setRemark('')
      setQuickMode(false)
    } catch (err: any) {
      console.error('[批量出库]', err)
      toast.error(failReason || `失败（已成功${successCount}/${lines.length}）`)
    } finally {
      setSubmitting(false)
    }
  }, [
    lines, linesSummary, shipModeValid, shipMode, offlineNote, quickMode, remark,
    trackingBound, trackingNo, user, queryClient, operatorName,
  ])
  // 更新 ref 供 findProductByBarcode 调用
  submitOutboundRef.current = submitOutbound

  // ============================================================
  // 手动选产品 → 加清单
  // ============================================================
  const handleAddActive = async () => {
    if (!activeProduct) return toast.warning('请先选产品')
    if (!activeLocationId) return toast.warning('请选库位')
    const qty = parseInt(activeQuantity, 10)
    if (!qty || qty <= 0) return toast.warning('数量必须>0')
    const trackQty = (activeProduct as any).track_qty !== false
    const inv = inventoryList?.find((i) => i.location_id === activeLocationId)
    if (trackQty) {
      if (!inv) { toast.warning('库位无效'); return }
      if (qty > Number(inv.quantity)) { toast.error(`库存仅 ${inv.quantity}`); return }
    }
    // 不记数量产品：不要求有库存记录，直接出库
    await addProductToLines(activeProduct, { qty, scanMode: false, preferFirstLocation: false, locationId: activeLocationId })
    setActiveProduct(null)
    setActiveLocationId('')
    setActiveQuantity('1')
    setActiveLocSearch('')
  }

  const handleManualSelect = (p: Product) => {
    setActiveProduct(p)
    setActiveLocationId('')
    setActiveQuantity('1')
  }

  const activeQtyNum = parseInt(activeQuantity, 10) || 0
  const isOverActive = activeTrackQty && !!activeLocationId && activeQtyNum > activeLocationQty

  return (
    <div className="flex flex-col h-full">
      {/* 重复出库警告：超大醒目横幅，黄边红底 + 闪烁，停留 10 秒（库管眼神不好反应慢） */}
      {dupWarning && (
        <div
          className="fixed top-3 left-1/2 -translate-x-1/2 z-[200] flex items-start gap-3 px-5 py-4 rounded-3xl bg-red-600 text-white shadow-2xl border-[5px] border-yellow-300 max-w-[94vw] animate-in fade-in slide-in-from-top-4"
          role="alert"
          style={{ animation: 'dupBlinkM 0.8s ease-in-out infinite' }}
        >
          <AlertTriangle className="h-10 w-10 flex-shrink-0 text-yellow-300 mt-0.5" />
          <div className="text-left flex-1 min-w-0">
            <div className="text-xl font-black leading-tight tracking-wide">⚠️ 该单号重复出库！</div>
            <div className="text-sm font-bold text-yellow-100 mt-1 break-all">
              单号 <span className="font-mono font-black text-lg text-white bg-red-800 px-1.5 py-0.5 rounded">{dupWarning.no}</span>
            </div>
            <div className="text-xs font-semibold text-red-50 mt-1">
              已于 {dupWarning.date} 出库过，请确认是否重复！
            </div>
          </div>
          <button
            type="button"
            className="p-1.5 rounded-xl hover:bg-red-700 transition-colors flex-shrink-0"
            onClick={() => {
              if (dupTimerRef.current) clearTimeout(dupTimerRef.current)
              setDupWarning(null)
            }}
            aria-label="关闭"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      )}
      <style>{`
        @keyframes dupBlinkM {
          0%, 100% { box-shadow: 0 0 0 0 rgba(250, 204, 21, 0.7), 0 25px 50px -12px rgba(0,0,0,0.5); }
          50% { box-shadow: 0 0 0 12px rgba(250, 204, 21, 0), 0 25px 50px -12px rgba(0,0,0,0.5); }
        }
      `}</style>
      {/* 顶部栏 */}
      <div className="flex items-center gap-2 px-3 py-2 border-b bg-background flex-shrink-0">
        <Button variant="ghost" size="icon" onClick={() => navigate(-1)} className="h-9 w-9 -ml-1.5">
          <ArrowLeft className="h-5 w-5" />
        </Button>
        <div className="flex-1 min-w-0">
          <h1 className="font-bold text-base flex items-center gap-1.5">
            <ArrowUpFromLine className="h-4 w-4 text-orange-600" />
            批量出库
          </h1>
          <p className="text-[11px] text-muted-foreground truncate">先填订单信息 → 加多个产品 → 一键提交</p>
        </div>
        <Button
          type="button"
          variant={quickMode ? 'default' : 'outline'}
          size="sm"
          onClick={() => {
            const v = !quickMode
            setQuickMode(v)
            if (v) {
              setScannerMode('product')
              setScannerOpen(true)
              toast.info('⚡ 连续扫产品码即加 1 件到清单')
            } else {
              setScannerOpen(false)
            }
          }}
          className="text-xs"
        >
          <Zap className="h-3.5 w-3.5 mr-1" />
          {quickMode ? '连续扫' : '快速扫码'}
        </Button>
      </div>

      {/* 滚动区 */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3 pb-32">
        {/* ============== 1. 订单信息 ============== */}
        <Card className="border-indigo-100">
          <CardContent className="p-3 space-y-3">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-indigo-700">
              <ClipboardList className="h-4 w-4" /> 订单信息（整单共用）
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setShipMode('online')}
                className={`flex flex-col items-center gap-1 p-3 rounded-xl border-2 transition ${
                  shipMode === 'online'
                    ? 'bg-gradient-to-br from-blue-50 to-blue-100 border-blue-500 text-blue-800 shadow-sm'
                    : 'bg-background border-border text-muted-foreground'
                }`}
              >
                <Truck className="h-5 w-5" />
                <span className="text-xs font-bold">线上快递</span>
              </button>
              <button
                type="button"
                onClick={() => setShipMode('offline')}
                className={`flex flex-col items-center gap-1 p-3 rounded-xl border-2 transition ${
                  shipMode === 'offline'
                    ? 'bg-gradient-to-br from-emerald-50 to-emerald-100 border-emerald-500 text-emerald-800 shadow-sm'
                    : 'bg-background border-border text-muted-foreground'
                }`}
              >
                <Store className="h-5 w-5" />
                <span className="text-xs font-bold">线下交易</span>
              </button>
            </div>
            {/* 单号 + 出库人 两列布局 */}
            <div className="grid grid-cols-2 gap-2">
              {/* 左列：快递单号 / 客户名 */}
              <div className="flex flex-col gap-2">
                {shipMode === 'online' ? (
                  <>
                    <Label className="text-xs font-medium">快递单号</Label>
                    <div className="flex gap-1">
                      <Input
                        ref={trackingInputRef}
                        value={trackingNo}
                        onChange={(e) => {
                          // 原样接收：输入过程中不改写内容，否则会打断扫码枪输入，字母会丢
                          const v = e.target.value
                          setTrackingNo(v)
                          setTrackingBound(false)
                          if (bindTimerRef.current) clearTimeout(bindTimerRef.current)
                          // 输入法还在拼写时先不判定，等拼完（onCompositionEnd）再处理
                          if ((e.nativeEvent as any).isComposing) return
                          bindTimerRef.current = setTimeout(() => {
                            if (bindTracking(v)) trackingInputRef.current?.blur()
                          }, 200)
                        }}
                        onCompositionEnd={(e) => {
                          const v = (e.target as HTMLInputElement).value
                          setTrackingNo(v)
                          setTrackingBound(false)
                          if (bindTimerRef.current) clearTimeout(bindTimerRef.current)
                          bindTimerRef.current = setTimeout(() => {
                            if (bindTracking(v)) trackingInputRef.current?.blur()
                          }, 200)
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            if (bindTimerRef.current) clearTimeout(bindTimerRef.current)
                            if (bindTracking(trackingNo)) trackingInputRef.current?.blur()
                          }
                        }}
                        placeholder="扫/输单号"
                        className={`h-10 text-sm font-mono tracking-wide flex-1 uppercase ${trackingBound ? 'border-green-500 bg-green-50' : ''}`}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="h-10 w-10 flex-shrink-0"
                        onClick={() => { setScannerMode('tracking'); setScannerOpen(true) }}
                        title="相机扫单号"
                      >
                        <Camera className="h-4 w-4" />
                      </Button>
                    </div>
                    <div className="flex gap-1 flex-1">
                      <Button
                        type="button"
                        variant={trackingBound ? 'outline' : 'default'}
                        className="flex-1 text-xs font-semibold h-full"
                        disabled={!trackingNo.trim()}
                        onClick={() => { if (trackingNo.trim()) bindTracking(trackingNo) }}
                      >
                        <Check className="h-3.5 w-3.5 mr-0.5" /> {trackingBound ? '已绑' : '绑定'}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        className="flex-1 text-xs font-semibold h-full"
                        onClick={() => {
                          if (bindTimerRef.current) clearTimeout(bindTimerRef.current)
                          setTrackingNo('')
                          setTrackingBound(false)
                          setTimeout(() => trackingInputRef.current?.focus(), 30)
                        }}
                      >
                        <X className="h-3.5 w-3.5 mr-0.5" /> 清空
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <Label className="text-xs font-medium">客户/用途</Label>
                    <Input
                      value={offlineNote}
                      onChange={(e) => setOfflineNote(e.target.value)}
                      placeholder="如：张老板"
                      className="h-10"
                    />
                    <div className="flex-1" />
                  </>
                )}
              </div>

              {/* 右列：出库人 */}
              <div className="flex flex-col gap-2">
                <Label className="text-xs font-medium">出库人</Label>
                <Input
                  value={operatorName}
                  onChange={(e) => setOperatorName(e.target.value)}
                  placeholder="手填或点下方"
                  className="h-10"
                />
                {/* 6个快捷名字按钮，3列2行整齐排列 */}
                <div className="grid grid-cols-3 gap-1 flex-1">
                  {getSettings().outboundStaff.map((name, i) => (
                    <Button
                      key={i}
                      type="button"
                      variant={name && operatorName === name ? 'default' : 'outline'}
                      size="sm"
                      className={`h-full px-1 text-[11px] ${!name ? 'opacity-50 border-dashed' : ''}`}
                      disabled={!name}
                      onClick={() => name && setOperatorName(operatorName === name ? '' : name)}
                    >
                      {name || `${i + 1}`}
                    </Button>
                  ))}
                </div>
              </div>
            </div>

            {/* 已绑定/提示 */}
            {shipMode === 'online' && trackingBound && (
              <div className="text-[11px] text-green-700 bg-green-50 rounded-md px-2 py-1.5 flex items-center gap-1">
                <Check className="h-3 w-3" />
                已绑定：<span className="font-mono font-bold">{trackingNo.trim()}</span>
              </div>
            )}
            {shipMode === 'online' && !trackingBound && (
              <div className="text-[11px] text-muted-foreground">💡 不绑定单号会记录为空（不影响出库）</div>
            )}
            {shipMode === 'offline' && (
              <div className="text-[11px] text-emerald-700 bg-emerald-50 rounded-md px-2 py-1.5 flex items-center gap-1">
                <Check className="h-3 w-3" /> 线下模式：不写入单号
              </div>
            )}
          </CardContent>
        </Card>

        {/* ============== 2. 加产品 ============== */}
        <Card>
          <CardContent className="p-3 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-orange-700">
                <Tag className="h-4 w-4" /> 添加出库产品
              </div>
              <div className="flex gap-1">
                <Button type="button" variant="outline" size="sm" className="text-xs h-8" onClick={() => setPickerOpen(true)}>
                  <Package className="h-3.5 w-3.5 mr-1" /> 手动选
                </Button>
                <Button type="button" variant="outline" size="sm" className="text-xs h-8" onClick={() => setBundlePickerOpen(true)}>
                  <Boxes className="h-3.5 w-3.5 mr-1 text-indigo-600" /> 组合
                </Button>
                <Button type="button" variant="outline" size="sm" className="text-xs h-8" onClick={() => { setScannerMode('product'); setScannerOpen(true) }}>
                  <Camera className="h-3.5 w-3.5 mr-1" /> 扫码
                </Button>
              </div>
            </div>

            {activeProduct ? (
              <div className="flex items-center gap-2 p-2.5 rounded-lg border bg-orange-50/60 border-orange-200">
                {activeProduct.image_path ? (
                  <img src={getProductImageUrl(activeProduct.image_path)} alt="" className="h-11 w-11 rounded-md object-cover" />
                ) : (
                  <div className="h-11 w-11 rounded-md bg-muted flex items-center justify-center"><ImagePlus className="h-5 w-5 text-muted-foreground/50" /></div>
                )}
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold truncate">{activeProduct.name}</div>
                  <div className="text-[11px] text-muted-foreground font-mono truncate">
                    SKU {activeProduct.sku || '-'} · {activeTrackQty ? `总库存 ${activeTotalStock}` : '不计数'}
                  </div>
                </div>
                <button type="button" onClick={() => { setActiveProduct(null); setActiveLocationId('') }} className="p-1.5 rounded-md text-muted-foreground hover:bg-orange-100">
                  <X className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <div className="h-14 border-2 border-dashed border-muted rounded-lg flex items-center justify-center text-[11px] text-muted-foreground bg-muted/30">
                  <ScanLine className="h-3.5 w-3.5 mr-1.5 text-orange-500" /> 相机扫
                </div>
                <div className="h-14 border-2 border-dashed border-muted rounded-lg flex items-center justify-center text-[11px] text-muted-foreground bg-muted/30">
                  <Package className="h-3.5 w-3.5 mr-1.5 text-orange-500" /> 手动选
                </div>
              </div>
            )}

            {activeProduct && (
              <>
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">选择库位 *</Label>
                  {invLoading && activeTrackQty ? (
                    <div className="h-9 border rounded-md text-xs text-muted-foreground px-3 flex items-center">加载中...</div>
                  ) : locationList.length === 0 ? (
                    <div className="p-2 rounded-md bg-amber-50 text-amber-800 text-xs flex items-center gap-1.5">
                      <X className="h-3.5 w-3.5" /> 暂无库存
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <div className="relative">
                        <MapPin className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                        <Input
                          placeholder="搜索库位..."
                          value={activeLocSearch}
                          onChange={(e) => setActiveLocSearch(e.target.value)}
                          className="pl-7 h-9 text-sm"
                        />
                      </div>
                      <div className="space-y-1.5 max-h-52 overflow-y-auto">
                        {locationList.filter((inv) => {
                          if (!activeLocSearch.trim()) return true
                          const kw = activeLocSearch.trim().toLowerCase()
                          const a = `${inv.location.warehouse.code}/${inv.location.code}`.toLowerCase()
                          const b = (inv.location.warehouse.name || '').toLowerCase()
                          const c = (inv.location.description || '').toLowerCase()
                          return a.includes(kw) || b.includes(kw) || c.includes(kw)
                        }).map((inv) => {
                          const selected = activeLocationId === inv.location_id
                          return (
                            <button
                              key={inv.id}
                              type="button"
                              onClick={() => setActiveLocationId(inv.location_id)}
                              className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg border text-left ${
                                selected ? 'bg-blue-100 border-blue-500 ring-2 ring-blue-300' : 'bg-blue-50/60 border-blue-200'
                              }`}
                            >
                              <div>
                                <div className="font-mono text-xs font-semibold text-blue-900">
                                  {inv.location.warehouse.code}/{inv.location.code}
                                </div>
                                <div className="text-[10px] text-muted-foreground truncate">
                                  {inv.location.warehouse.name}
                                </div>
                              </div>
                              <div className="text-right">
                                <div className="text-sm font-bold text-blue-900">{activeTrackQty ? inv.quantity : '不计数'}</div>
                                {activeTrackQty && (
                                  <div className="text-[10px] text-muted-foreground">{activeProduct.unit}</div>
                                )}
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <div className="flex-1">
                    <Label className="text-xs font-medium">数量 * {activeTrackQty ? `（可用：${activeLocationQty}）` : '（不计数）'}</Label>
                    <div className="flex items-center gap-1.5 mt-1 bg-white border rounded-lg p-0.5">
                      <button
                        type="button"
                        onClick={() => setActiveQuantity(String(Math.max(1, activeQtyNum - 1)))}
                        className="h-8 w-8 rounded-md hover:bg-orange-100 text-orange-700 font-bold"
                      ><Minus className="h-3 w-3 mx-auto" /></button>
                      <Input
                        type="number"
                        step="1"
                        value={activeQuantity}
                        onChange={(e) => {
                          const n = parseInt(e.target.value, 10)
                          setActiveQuantity(isNaN(n) || n < 1 ? '' : String(n))
                        }}
                        onWheel={(e) => {
                          e.preventDefault()
                          const dir = (e as unknown as WheelEvent).deltaY
                          const cur = parseInt((e.target as HTMLInputElement).value, 10) || 1
                          const next = dir < 0 ? cur + 1 : Math.max(1, cur - 1)
                          setActiveQuantity(String(next))
                        }}
                        className={`h-8 border-none shadow-none p-0 text-center text-sm font-bold ${isOverActive ? '!text-red-600' : ''}`}
                      />
                      <button
                        type="button"
                        onClick={() => setActiveQuantity(String(activeQtyNum + 1))}
                        disabled={activeTrackQty && !!activeLocationId && activeQtyNum >= activeLocationQty}
                        className="h-8 w-8 rounded-md hover:bg-orange-100 disabled:opacity-40 text-orange-700 font-bold"
                      ><Plus className="h-3 w-3 mx-auto" /></button>
                    </div>
                  </div>
                  <div className="pt-5">
                    <Button
                      type="button"
                      onClick={handleAddActive}
                      disabled={!activeLocationId || !activeQtyNum || !!isOverActive}
                      className="bg-gradient-to-r from-orange-500 to-orange-600 hover:from-orange-600 hover:to-orange-700"
                    >
                      <Plus className="h-4 w-4 mr-1" /> 加清单
                    </Button>
                  </div>
                </div>
              </>
            )}
          </CardContent>
        </Card>

        {/* ============== 3. 出库清单 ============== */}
        <Card className="border-orange-100">
          <div className="px-3 py-2.5 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShoppingCart className="h-4 w-4 text-orange-600" />
              <div className="text-sm font-bold">出库清单</div>
              {lines.length > 0 && (
                <span className="text-[10px] bg-orange-500 text-white rounded-full px-1.5 py-0.5 font-bold">
                  {lines.length}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={clearLines}
              disabled={lines.length === 0}
              className="text-xs text-muted-foreground hover:text-red-500 disabled:opacity-40 flex items-center gap-1"
            >
              <RefreshCcw className="h-3.5 w-3.5" /> 清空
            </button>
          </div>
          <CardContent className="p-3 pt-0">
            {lines.length === 0 ? (
              <div className="py-10 text-center text-muted-foreground border-2 border-dashed rounded-xl bg-muted/30">
                <ShoppingCart className="h-10 w-10 mx-auto mb-2 opacity-40 text-orange-500" />
                <div className="text-sm font-medium">清单为空</div>
                <div className="text-[11px] mt-0.5 opacity-80">扫产品或点"加清单"按钮</div>
              </div>
            ) : (
              <div className="space-y-2">
                {lines.map((l, idx) => (
                  <div key={l.lineId} className="p-2.5 rounded-xl border bg-gradient-to-br from-white to-orange-50/40 shadow-sm">
                    <div className="flex items-center gap-2 mb-2">
                      <div className="h-6 w-6 flex-shrink-0 rounded-full bg-orange-500 text-white text-xs font-bold flex items-center justify-center">
                        {idx + 1}
                      </div>
                      {l.product.image_path ? (
                        <img src={getProductImageUrl(l.product.image_path)} alt="" className="h-9 w-9 rounded-md object-cover" />
                      ) : (
                        <div className="h-9 w-9 rounded-md bg-orange-100 flex items-center justify-center flex-shrink-0">
                          <Package className="h-4 w-4 text-orange-600" />
                        </div>
                      )}
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-semibold truncate">{l.product.name}</div>
                        <div className="text-[10px] text-muted-foreground font-mono truncate">
                          {l.locationLabel}
                          {l.scanMode && (
                            <span className="ml-1.5 text-indigo-600 bg-indigo-50 px-1 rounded">扫码</span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeLine(l.lineId)}
                        className="h-7 w-7 rounded-md text-red-500 hover:bg-red-50 flex-shrink-0"
                      ><Trash2 className="h-4 w-4" /></button>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1 bg-white border rounded-lg p-0.5">
                        <button
                          type="button"
                          onClick={() => updateLineQty(l.lineId, l.quantity - 1)}
                          disabled={l.quantity <= 1}
                          className="h-7 w-7 rounded-md hover:bg-orange-100 disabled:opacity-40 text-orange-700"
                        ><Minus className="h-3 w-3 mx-auto" /></button>
                        <Input
                          type="number"
                          step="1"
                          value={l.quantity}
                          onChange={(e) => updateLineQty(l.lineId, parseInt(e.target.value, 10))}
                          onWheel={(e) => {
                            e.preventDefault()
                            const dir = (e as unknown as WheelEvent).deltaY
                            const cur = parseInt((e.target as HTMLInputElement).value, 10) || 1
                            const next = dir < 0 ? cur + 1 : Math.max(1, cur - 1)
                            updateLineQty(l.lineId, next)
                          }}
                          className="h-7 w-14 border-none shadow-none p-0 text-center text-sm font-bold"
                        />
                        <button
                          type="button"
                          onClick={() => updateLineQty(l.lineId, l.quantity + 1)}
                          disabled={(l.product as any).track_qty !== false && l.quantity >= l.locationAvailable}
                          className="h-7 w-7 rounded-md hover:bg-orange-100 disabled:opacity-40 text-orange-700"
                        ><Plus className="h-3 w-3 mx-auto" /></button>
                      </div>
                      <div className="text-right">
                        <div className="text-xs text-muted-foreground">
                          {(l.product as any).track_qty !== false ? `可用 ${l.locationAvailable}` : '不计数'}
                        </div>
                        <div className="text-base font-bold text-orange-700">
                          × {l.unit}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
                {/* 汇总条 */}
                <div className="mt-3 p-3 rounded-xl bg-gradient-to-r from-orange-500 via-orange-600 to-rose-500 text-white shadow">
                  <div className="text-[11px] opacity-90 mb-0.5">
                    {shipMode === 'offline' ? '📍 线下交易' : `📦 ${trackingBound ? trackingNo.trim() : '单号未绑定'}`}
                  </div>
                  <div className="font-bold mb-2">
                    {linesSummary.skuCount} 种 · 共 {linesSummary.totalQty} 件
                  </div>
                  <Button
                    type="button"
                    onClick={submitOutbound}
                    disabled={submitting || !shipModeValid}
                    size="sm"
                    className="w-full bg-white text-orange-700 hover:bg-orange-50 font-bold shadow"
                  >
                    {submitting ? (
                      <><RefreshCcw className="h-4 w-4 mr-1.5 animate-spin" /> 出库中...</>
                    ) : (
                      <><Send className="h-4 w-4 mr-1.5" /> 确认批量出库</>
                    )}
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* 备注 */}
        <Card>
          <CardContent className="p-3 space-y-1.5">
            <Label className="text-xs font-medium">整单备注（可选）</Label>
            <Textarea
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
              rows={2}
              placeholder="整单备注（赠品/原因等）"
            />
          </CardContent>
        </Card>
      </div>

      {/* 底部浮动提交（便于快速按到） */}
      {lines.length > 0 && (
        <div className="sticky bottom-0 border-t bg-background/95 backdrop-blur-sm px-3 py-2 flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-xs text-muted-foreground">
                {shipMode === 'offline' ? '线下交易' : `单号 ${trackingBound ? trackingNo.trim() : '（空）'}`}
              </div>
              <div className="text-sm font-bold">
                {linesSummary.skuCount} 种 / {linesSummary.totalQty} 件
              </div>
            </div>
            <Button
              type="button"
              onClick={submitOutbound}
              disabled={submitting || !shipModeValid}
              size="sm"
              className="bg-gradient-to-r from-orange-500 to-orange-600 hover:from-orange-600 hover:to-orange-700 text-white font-bold shadow"
            >
              {submitting ? (
                <><RefreshCcw className="h-4 w-4 mr-1 animate-spin" /> 出库中</>
              ) : (
                <><ArrowUpFromLine className="h-4 w-4 mr-1" /> 批量出库</>
              )}
            </Button>
          </div>
        </div>
      )}

      {/* 弹窗：选产品 */}
      <ProductPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onSelect={handleManualSelect}
      />
      {/* 弹窗：扫码 */}
      {scannerOpen && (
        <Scanner
          open
          onScan={handleScannerResult}
          onClose={() => setScannerOpen(false)}
        />
      )}

      {/* 组合选择弹窗 */}
      {bundlePickerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setBundlePickerOpen(false)}
        >
          <div
            className="bg-background rounded-xl shadow-xl max-w-sm w-full max-h-[80vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-3 border-b">
              <h3 className="font-bold text-sm flex items-center gap-1.5">
                <Boxes className="h-4 w-4 text-indigo-600" />
                选组合出库
              </h3>
              <button onClick={() => setBundlePickerOpen(false)} className="text-muted-foreground">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-3 space-y-2">
              {bundleList.length === 0 ? (
                <div className="text-center py-8 text-muted-foreground text-sm">
                  还没有组合
                </div>
              ) : (
                bundleList.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => {
                      expandBundleToLines(b)
                      setBundlePickerOpen(false)
                    }}
                    className="w-full text-left p-2.5 rounded-lg border bg-indigo-50/30 hover:bg-indigo-100/50 transition"
                  >
                    <div className="flex items-center justify-between">
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-sm flex items-center gap-1">
                          <Boxes className="h-3.5 w-3.5 text-indigo-600 flex-shrink-0" />
                          <span className="truncate">{b.name}</span>
                        </div>
                        <div className="text-[10px] text-muted-foreground font-mono">
                          {b.code} · {b.product_bundle_items?.length || 0} 个产品
                        </div>
                      </div>
                      <Plus className="h-4 w-4 text-indigo-500 flex-shrink-0" />
                    </div>
                    {b.product_bundle_items && b.product_bundle_items.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {b.product_bundle_items.map((item) => (
                          <span key={item.product_id} className="text-[9px] bg-white border rounded px-1 py-0.5">
                            {item.product?.name || '未知'} ×{item.quantity}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
