import { randomBytes } from 'node:crypto';
import { createService } from '../src/service.mjs';

const now = Date.now();
const H = 3600_000;
const D = 24 * H;

const demoByAccount = {
  'fixture-taobao': {
    orders: [
      { platformOrderId: 'TB-DEMO-001', title: '演示：绿联 65W 氮化镓充电器套装', amount: 89.9, orderDate: now - 3 * D, orderStatus: '待收货', refundStatus: '' },
      { platformOrderId: 'TB-DEMO-002', title: '演示：机械键盘 PBT 键帽（在途）', amount: 128, orderDate: now - 2 * D, orderStatus: '运输中', refundStatus: '' },
    ],
    shipments: [
      {
        platformOrderId: 'TB-DEMO-001', waybillNo: 'ZTO7800123456', carrier: '中通快递', status: 'arrived',
        pickupCode: '7-6-7042', station: '幸福小区菜鸟驿站 2号柜', arrivalAt: now - 2 * H, arrivalAtSource: 'platform_event', arrivalAtPrecision: 'minute',
        logisticsState: 'ok', logisticsCheckedAt: now - 10 * 60000, updatedAt: now - 2 * H,
        logisticsEvents: [
          { time: now - 2 * H, description: '快件已暂存至幸福小区菜鸟驿站 2号柜，凭取件码 7-6-7042 领取' },
          { time: now - 5 * H, description: '【中山市】快递员张师傅（13800138000）正在派件' },
          { time: now - 28 * H, description: '【广州市】快件已从广州转运中心发出' },
        ],
      },
      {
        platformOrderId: 'TB-DEMO-002', waybillNo: 'SF1680098765', carrier: '顺丰速运', status: 'transit',
        pickupCode: '', station: '', arrivalAt: 0,
        logisticsState: 'ok', logisticsCheckedAt: now - 15 * 60000, updatedAt: now - 3 * H,
        logisticsEvents: [
          { time: now - 3 * H, description: '【深圳市】快件已到达深圳宝安集散中心' },
          { time: now - 14 * H, description: '【杭州市】顺丰速运已收取快件' },
        ],
      },
    ],
    warnings: ['本机 fixture：全部为模拟包裹，没有登录真实平台'],
  },
  'fixture-pdd': {
    orders: [
      { platformOrderId: 'PDD-DEMO-001', title: '演示：维达抽纸 24 包整箱装', amount: 36.5, orderDate: now - 2 * D, orderStatus: '待收货', refundStatus: '' },
      { platformOrderId: 'PDD-DEMO-002', title: '演示：免打孔厨房置物架（待发货）', amount: 19.8, orderDate: now - 6 * H, orderStatus: '待发货', refundStatus: '' },
    ],
    shipments: [
      {
        platformOrderId: 'PDD-DEMO-001', waybillNo: 'YT9900456789', carrier: '圆通速递', status: 'arrived',
        pickupCode: '3-1-2088', station: '东门丰巢快递柜', arrivalAt: now - 4 * H, arrivalAtSource: 'locker_arrival', arrivalAtPrecision: 'second',
        logisticsState: 'ok', logisticsCheckedAt: now - 20 * 60000, updatedAt: now - 4 * H,
        logisticsEvents: [
          { time: now - 4 * H, description: '已存放至东门丰巢快递柜，取件码 3-1-2088' },
          { time: now - 8 * H, description: '圆通派件员李师傅（13900139000）正在为您派件' },
        ],
      },
    ],
    warnings: [],
  },
  'fixture-jd': {
    orders: [
      { platformOrderId: 'JD-DEMO-001', title: '演示：京东自营 32GB DDR5 内存条', amount: 649, orderDate: now - 1 * D, orderStatus: '已送达', refundStatus: '' },
    ],
    shipments: [
      {
        platformOrderId: 'JD-DEMO-001', waybillNo: 'JD0099887766', carrier: '京东物流', status: 'signed',
        pickupCode: '', station: '', arrivalAt: now - 1 * H, arrivalAtSource: 'platform_event', arrivalAtPrecision: 'minute',
        logisticsState: 'ok', logisticsCheckedAt: now - 5 * 60000, updatedAt: now - 1 * H,
        logisticsEvents: [
          { time: now - 1 * H, description: '您的快件已放至家门口，请及时查收' },
          { time: now - 4 * H, description: '京东快递员王师傅（13700137000）正在派送' },
        ],
      },
    ],
    warnings: [],
  },
};

const port = Number(process.env.PORT || 8787);
const adminToken = process.env.ADMIN_TOKEN || randomBytes(32).toString('base64url');
const service = createService({
  encryptionKey: randomBytes(32).toString('hex'),
  adminToken,
  baseUrl: `http://127.0.0.1:${port}`,
  fixture: true,
  scheduler: false,
  enableDeviceApi: false,
  authMode: (process.env.AUTH_MODE || 'readonly').trim().toLowerCase(),
  corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173').split(','),
  collector: async account => demoByAccount[account.id] || demoByAccount['fixture-taobao'],
});

const selfFamily = service.store.saveFamily({ name: '本人' });
const altFamily = service.store.saveFamily({ name: '买菜小号' });
const tb = service.store.saveAccount({ platform: 'taobao', familyId: selfFamily.id, label: '淘宝主号', cookie: 'fixture-only' }, 'fixture-taobao', true);
const jd = service.store.saveAccount({ platform: 'jd', familyId: selfFamily.id, label: '京东自营号', cookie: 'fixture-only' }, 'fixture-jd', true);
const pdd = service.store.saveAccount({ platform: 'pdd', familyId: altFamily.id, label: '拼多多小号', cookie: 'fixture-only' }, 'fixture-pdd', true);
service.store.importResult(tb.id, demoByAccount['fixture-taobao']);
service.store.importResult(jd.id, demoByAccount['fixture-jd']);
service.store.importResult(pdd.id, demoByAccount['fixture-pdd']);

service.server.listen(port, '127.0.0.1', () => console.log(`FIXTURE ONLY — ephemeral simulated data, no platform requests\nWeb Console: http://127.0.0.1:${port}\nAdmin token: ${adminToken}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await service.close(); process.exit(0); });
