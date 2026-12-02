import test from 'node:test';
import assert from 'node:assert/strict';

import { collectCainiao, fetchCainiaoIdentityCode, keepAliveCainiao } from '../src/providers/cainiao.mjs';
import { createFengchaoAuth, collectFengchao } from '../src/providers/fengchao.mjs';
import { collectMi, miBindPhone, miListPhones, miUnbindPhone } from '../src/providers/mi.mjs';
import { collectJd, isJdNonExpressOrder, keepAliveJd } from '../src/providers/jd.mjs';
import { collectPddStation, fetchPddIdentityCode } from '../src/providers/pdd.mjs';
import { lookupWaybillPublic } from '../src/providers/manual-lookup.mjs';

test('Cainiao handles TOKEN_EXOIRED retry, collects packages, and fetches identity QR', async () => {
  let calls = 0;
  const mockFetch = async (url) => {
    calls++;
    const u = String(url);
    if (u.includes('querypdspackagedatalist')) {
      if (calls === 1) {
        return new Response(JSON.stringify({ ret: ['FAIL_SYS_TOKEN_EXOIRED::令牌过期'] }), {
          status: 200,
          headers: { 'set-cookie': '_m_h5_tk=newtok_999; Path=/' },
        });
      }
      return new Response(
        JSON.stringify({
          ret: ['SUCCESS::调用成功'],
          data: {
            totalPage: 1,
            packages: [
              {
                mailNo: 'YT1122334455667',
                cpName: '圆通速递',
                packageStatus: 'ARRIVED',
                stationInfo: { stationName: '东门菜鸟驿站', authCode: '12-1-8899' },
                packageItem: [{ itemTitle: '无线吸尘器', itemPic: '//img.alicdn.com/vac.jpg' }],
                lastLogisticTime: '2026-11-30 10:00:00',
                lastLogisticDetail: '已入库',
              },
              {
                mailNo: 'ZTO999888777',
                cpName: '中通',
                packageStatus: 'ARRIVED',
                stationInfo: { stationName: '北门驿站', authCode: 'needsms' },
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (u.includes('queryalltrace')) {
      return new Response(JSON.stringify({ ret: ['SUCCESS::ok'], data: {} }), { status: 200 });
    }
    if (u.includes('nbpickup.identitycode.get')) {
      return new Response(
        JSON.stringify({
          ret: ['SUCCESS::ok'],
          data: { model: { identityCode: 'CN8877665544', expireTime: 300, fullname: '测试站点' } },
        }),
        { status: 200 },
      );
    }
    if (u.includes('package.count.query')) {
      return new Response(JSON.stringify({ ret: ['FAIL_SYS_SESSION_EXPIRED::登录失效'] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const res = await collectCainiao('_m_h5_tk=oldtok_1; cookie2=abc; unb=123', { fetchImpl: mockFetch, now: () => 1700000000000 });
  assert.equal(res.parcels.length, 2);
  assert.equal(res.parcels[0].pickupCode, '12-1-8899');
  assert.equal(res.parcels[0].productImage, 'https://img.alicdn.com/vac.jpg');
  // Placeholder 'needsms' rejected cleanly
  assert.equal(res.parcels[1].pickupCode, '');
  assert.ok(res.refreshedCookie.includes('newtok_999'));

  const idRes = await fetchCainiaoIdentityCode('_m_h5_tk=newtok_999; cookie2=abc', { fetchImpl: mockFetch });
  assert.equal(idRes.code, 'CN8877665544');
  assert.ok(idRes.qrDataUrl.startsWith('data:image/png;base64,'));

  const hb = await keepAliveCainiao('_m_h5_tk=newtok_999; cookie2=abc', { fetchImpl: mockFetch });
  assert.equal(hb.ok, false);
  assert.equal(hb.outcome, 'auth_expired');
});

test('Fengchao sends code, logs in, and parses cabinets', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const chunkLen = Math.ceil(spkiDer.length / 5);
  const chunks = Array.from({ length: 5 }, (_, i) => spkiDer.slice(i * chunkLen, (i + 1) * chunkLen));
  const seenUrls = [];

  const mockFetch = async (url, init) => {
    const u = new URL(String(url));
    seenUrls.push({ pathname: u.pathname, params: Object.fromEntries(u.searchParams.entries()), method: init?.method });
    if (u.pathname.includes('secureCheckMobile')) {
      return new Response(
        JSON.stringify({
          code: '150100000',
          msg: '操作成功',
          data: {
            key1: chunks[2],
            key2: chunks[0],
            key3: chunks[4],
            key4: chunks[1],
            key5: chunks[3],
            keyOrder: '2,4,1,5,3',
            requestCode: 'req1',
            clientIp: '1.2.3.4',
            timestamp: '123456',
            needSliderCode: false,
          },
        }),
        { status: 200 },
      );
    }
    if (u.pathname.includes('secureSendCode')) {
      return new Response(JSON.stringify({ code: '0', success: true }), { status: 200 });
    }
    if (u.pathname.includes('secureLoginByPhone')) {
      return new Response(JSON.stringify({ code: '0' }), {
        status: 200,
        headers: { authorization: 'Bearer fc_tok_xyz' },
      });
    }
    if (u.pathname.includes('queryWaitPick')) {
      return new Response(
        JSON.stringify({
          code: '030100000',
          msg: '处理成功',
          data: {
            cabinets: [
              {
                address: '3号楼丰巢柜',
                boxes: [{ packages: [{ expressId: 'SF1234567890123', code: '66778899', companyName: '顺丰速运', putTime: 1700000000 }] }],
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  };

  const auth = createFengchaoAuth({ fetchImpl: mockFetch, now: () => 1700000000000 });
  const sent = await auth.sendCode('13800138000');
  assert.equal(sent.maskedMobile, '138****8000');
  const logged = await auth.login('13800138000', '123456');

  const sendReq = seenUrls.find((r) => r.pathname.endsWith('/secureSendCode'));
  assert.equal(sendReq.method, 'POST');
  assert.equal(sendReq.params.opCode, '30b2718363204beeae98b7d03a75c3a4');
  assert.equal(sendReq.params.type, '11');
  assert.ok(sendReq.params.sign.length > 20);

  const loginReq = seenUrls.find((r) => r.pathname.endsWith('/secureLoginByPhone'));
  assert.equal(loginReq.method, 'POST');
  assert.equal(loginReq.params.opCode, '30b2718363204beeae98b7d03a75c3a4');
  assert.equal(loginReq.params.verifyCode, '123456');
  assert.ok(loginReq.params.sign.length > 20);

  const res = await collectFengchao(logged.credential, { fetchImpl: mockFetch, now: () => 1700000100000 });
  assert.equal(res.parcels.length, 1);
  assert.equal(res.parcels[0].pickupCode, '66778899');
  assert.equal(res.parcels[0].station, '3号楼丰巢柜');
});

test('Mi phone bind/unbind and encrypted getList collection', async () => {
  const baseCred = JSON.stringify({ token: 'mi_tok', cUserId: '10086', phones: [] });
  const bound = miBindPhone(baseCred, '13911112222');
  assert.equal(miListPhones(bound.credential)[0].masked, '139****2222');

  const { miAesEncrypt } = await import('../src/providers/mi.mjs');
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('/cpa/express/v2/getList')) {
      const respCipher = miAesEncrypt(
        JSON.stringify({
          code: '0',
          data: {
            expressList: [
              {
                mailNo: 'JT1122334455667',
                cpName: '极兔速递',
                pickupCode: '2-3-401',
                stationName: '兔喜超市',
                productName: '键盘腕托',
              },
            ],
          },
        }),
      );
      return new Response(respCipher, { status: 200 });
    }
    return new Response(miAesEncrypt(JSON.stringify({ code: '0', data: {} })), { status: 200 });
  };

  const res = await collectMi(bound.credential, { fetchImpl: mockFetch, now: () => 1700000000000 });
  assert.equal(res.parcels.length, 1);
  assert.equal(res.parcels[0].pickupCode, '2-3-401');
  const unbound = miUnbindPhone(bound.credential, bound.phones[0].id);
  assert.equal(unbound.phones.length, 0);
});

test('Mi getList uses application/json, AES-CBC body/response encryption, unescaped serviceToken, and name/details/stateNum fields', async () => {
  const { miAesCbcEncrypt, miAesCbcDecrypt } = await import('../src/providers/mi.mjs');
  const cred = JSON.stringify({
    token: 'tok+ab/cd==',
    cUserId: 'cU+123==',
    userId: '10086',
    passToken: 'pt_1',
    phones: ['13911112222'],
  });
  const captured = [];
  const mockFetch = async (url, init) => {
    const u = new URL(String(url));
    const bodyPlain = JSON.parse(miAesCbcDecrypt(init.body));
    captured.push({
      path: u.pathname,
      contentType: init.headers['Content-Type'],
      cookie: init.headers.Cookie,
      bodyPlain,
    });
    if (u.pathname === '/cpa/express/v2/getList') {
      const cipherData = miAesCbcEncrypt(
        JSON.stringify({
          expressList: [
            {
              mailNo: 'SF1234567890123',
              name: '顺丰速运',
              state: '快递柜存放',
              stateNum: 106,
              details: [{ time: '2026-12-01 12:00:00', desc: '快件已存放在丰巢快递柜，取件码 11223344' }],
            },
            {
              mailNo: 'JD1122334455667',
              name: '京东快递',
              state: '已签收',
              stateNum: 107,
              details: [{ time: '2026-12-01 09:00:00', desc: '您的快件已签收' }],
            },
          ],
        }),
      );
      return new Response(JSON.stringify({ code: 0, message: 'success', data: cipherData }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0, message: 'success', data: miAesCbcEncrypt(JSON.stringify({ details: [] })) }), { status: 200 });
  };

  const res = await collectMi(cred, { fetchImpl: mockFetch, now: () => 1700000000000 });
  assert.equal(captured[0].contentType, 'application/json');
  assert.equal(captured[0].cookie, 'serviceToken=tok+ab/cd==; cUserId=cU+123==');
  assert.equal(captured[0].bodyPlain.userSignal.userId, '10086');
  assert.equal(captured[0].bodyPlain.userSignal.oaid, '0000000000000000');
  // Signed parcel (stateNum 107) should not trigger an extra v2/query call
  assert.equal(captured.filter((c) => c.path === '/cpa/express/v2/query').length, 1);

  assert.equal(res.parcels.length, 2);
  assert.equal(res.parcels[0].carrier, '顺丰速运');
  assert.equal(res.parcels[0].platformStatus, 'arrived');
  assert.equal(res.parcels[0].events.length, 1);
  assert.equal(res.parcels[1].carrier, '京东物流');
  assert.equal(res.parcels[1].platformStatus, 'signed');
});

test('JD filters flash delivery, uses desktop UA + eid token, runs lightweight heartbeat & SSO recovery, and detects expiry', async () => {
  assert.equal(isJdNonExpressOrder({ orderType: 4, statusInfo: { orderStateName: '配送中' } }), true);
  assert.equal(isJdNonExpressOrder({ orderType: 0, wareList: [{ name: '京东秒送鲜奶', wareType: 0 }], statusInfo: { orderStateName: '配送中' } }), true);
  assert.equal(isJdNonExpressOrder({ orderType: 0, wareList: [{ name: '显示器支架', wareType: 0 }], statusInfo: { orderStateName: '等待收货' } }), false);

  // 1. Lightweight loginservice heartbeat avoids hitting pcorder_center_list and rotates Set-Cookie
  const lightSeen = [];
  const mockLightAlive = async (url, init) => {
    lightSeen.push({ url: String(url), ua: init?.headers?.['User-Agent'] });
    if (String(url).includes('passport.jd.com/loginservice.aspx')) {
      return new Response('jsonpLogin({"Identity":{"IsAuthenticated":true,"Unick":"test","Name":"test"}})', {
        status: 200,
        headers: { 'set-cookie': 'thor=rotated_thor_2; Path=/' },
      });
    }
    throw new Error(`Unexpected API hit during healthy lightweight keepalive: ${url}`);
  };
  const hbOk = await keepAliveJd('thor=old_thor_1; pin=u1', { fetchImpl: mockLightAlive });
  assert.equal(hbOk.ok, true);
  assert.equal(hbOk.outcome, 'ok');
  assert.ok(hbOk.rotatedCookie.includes('thor=rotated_thor_2'));
  assert.match(lightSeen[0].ua, /Macintosh/);

  // 2. collectJd sends DESKTOP_UA + x-api-eid-token, includes orderId in altWaybills, and retries once on ACCOUNT_EXPIRED when persistent SSO recovers
  const seenApi = [];
  let refreshedCookie = '';
  const mockCollectRecover = async (url, init) => {
    const u = new URL(String(url));
    seenApi.push({
      functionId: u.searchParams.get('functionId'),
      eid: u.searchParams.get('x-api-eid-token'),
      ua: init?.headers?.['User-Agent'],
      cookie: init?.headers?.Cookie,
    });
    if (String(init?.headers?.Cookie || '').includes('thor=dead_thor')) {
      return new Response(JSON.stringify({ code: 3 }), { status: 200 });
    }
    if (u.searchParams.get('functionId') === 'pcorder_center_list') {
      return new Response(
        JSON.stringify({
          code: '0',
          data: {
            orderList: u.searchParams.get('t') && seenApi.filter((x) => x.functionId === 'pcorder_center_list').length <= 2
              ? [{ orderId: '3699460000747704', orderType: 0, statusInfo: { orderState: 16, orderStateName: '等待收货' }, wareList: [{ name: '光纤线' }] }]
              : [],
          },
        }),
        { status: 200 },
      );
    }
    if (u.searchParams.get('functionId') === 'pcdetail_traceMultiPackage') {
      return new Response(
        JSON.stringify({
          code: '0',
          multiPackageTrackInfoList: [
            {
              carriageInfo: { carriageId: 'JD0272091859933', carrier: '京东物流' },
              trackGroupInfo: { orderTrackShowList: [{ CreationTime: '2026-12-02 09:00:00', StatusName: '派送中', Content: '正在派送' }] },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  };
  const recoveredRes = await collectJd('thor=dead_thor; 3AB9D23F7A4B3CSS=eid_token_99', {
    accountId: 'jd-acc-1',
    fetchImpl: mockCollectRecover,
    onCookieRefresh: (c) => {
      refreshedCookie = c;
    },
    recoverImpl: async () => 'thor=fresh_thor_888; 3AB9D23F7A4B3CSS=eid_token_99',
  });
  assert.equal(recoveredRes.parcels.length, 1);
  assert.equal(recoveredRes.parcels[0].waybillNo, 'JD0272091859933');
  assert.deepEqual(recoveredRes.parcels[0].altWaybills, ['3699460000747704']);
  assert.ok(refreshedCookie.includes('thor=fresh_thor_888'));
  assert.equal(seenApi[0].eid, 'eid_token_99');
  assert.match(seenApi[0].ua, /Macintosh/);
  assert.ok(!/iPhone|Android/i.test(seenApi[0].ua));

  // 3. Real expired cookie still throws / reports auth_expired when recovery yields nothing
  const mockJd = async (url) => {
    if (String(url).includes('api.m.jd.com')) {
      return new Response(JSON.stringify({ code: 3 }), { status: 200 });
    }
    return new Response('', { status: 302, headers: { location: 'https://plogin.m.jd.com/login/login' } });
  };
  const jdHb = await keepAliveJd('thor=expired', { fetchImpl: mockJd, recoverImpl: async () => '' });
  assert.equal(jdHb.outcome, 'auth_expired');

  const mockPdd = async (url) => {
    const u = String(url);
    if (u.includes('bind/mobile/station/package')) return new Response(JSON.stringify({ success: true, error_code: 0 }), { status: 200 });
    if (u.includes('station/package')) {
      return new Response(
        JSON.stringify({
          success: true,
          result: {
            combine_list: [
              {
                company_name: '南街多多买菜点',
                combine_track_list: [{ tracking_number: 'STO123456789012', pick_code: '665544', user_relation_flag: false }],
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (u.includes('generate_identification_code')) {
      return new Response(JSON.stringify({ success: true, result: { identification_code: 'PDD_ID_999', expire_mills: 300000, mobile_info: '138****8000' } }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ success: true, result: { traces: [] } }), { status: 200 });
  };
  const pddRes = await collectPddStation('PDDAccessToken=tok; pdd_user_id=123', { fetchImpl: mockPdd });
  assert.equal(pddRes.parcels.length, 1);
  assert.equal(pddRes.parcels[0].pickupCode, '665544');
  const pddId = await fetchPddIdentityCode('PDDAccessToken=tok; pdd_user_id=123', { fetchImpl: mockPdd });
  assert.equal(pddId.code, 'PDD_ID_999');

  // Public no-login MTOP manual lookup
  const mockPublic = async (url) => {
    const u = String(url);
    if (u.includes('querycpbymailno')) return new Response(JSON.stringify({ ret: ['SUCCESS::ok'], data: { result: [{ tpCode: 'SF' }] } }), { status: 200 });
    return new Response(
      JSON.stringify({
        ret: ['SUCCESS::ok'],
        data: { result: [{ cpName: '顺丰速运', detailList: [{ time: '2026-12-01 10:00:00', desc: '顺丰速运 已收取快件' }] }] },
      }),
      { status: 200 },
    );
  };
  const pub = await lookupWaybillPublic('SF1234567890123', { fetchImpl: mockPublic });
  assert.equal(pub.carrier, '顺丰速运');
  assert.equal(pub.events.length, 1);
});

test('PDD station track passes query_type/source_type and does not treat track-not-found 40001 as expired', async () => {
  const seenBodies = [];
  const seenPaths = [];
  const mockSuccess = async (url, init) => {
    const u = new URL(String(url));
    seenPaths.push(u.pathname + u.search);
    if (u.pathname.includes('bind/mobile/station/package')) {
      return new Response(JSON.stringify({ success: true, error_code: '0' }), { status: 200 });
    }
    if (u.pathname.includes('station/package')) {
      return new Response(
        JSON.stringify({
          success: true,
          error_code: '0',
          result: {
            combine_list: [
              {
                company_name: '西街多多驿站',
                combine_track_list: [
                  {
                    order_sn: 'ORD-1001',
                    shipping_id: 132,
                    source_type: 12,
                    tracking_number: 'YT1234567890123',
                    pick_code: '12-3-45',
                    user_relation_flag: false,
                  },
                ],
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (u.pathname === '/api/express/dsd/trackbox/shipping/track') {
      seenBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          shipping: {
            shipping_name: '圆通速递',
            traces: [{ timestamp: 1733040000, info: '【西街多多驿站】已代收，请凭取件码12-3-45取件' }],
          },
          error_code: null,
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  };

  const resOk = await collectPddStation('PDDAccessToken=tok; pdd_user_id=123', { fetchImpl: mockSuccess });
  assert.equal(resOk.parcels.length, 1);
  assert.equal(resOk.parcels[0].carrier, '圆通速递');
  assert.equal(resOk.parcels[0].events.length, 1);
  assert.equal(resOk.parcels[0].events[0].time, 1733040000000);
  assert.equal(seenBodies[0].query_type, 1);
  assert.equal(seenBodies[0].source_type, 12);

  // Track-not-found 40001 on HTTP 200 falls back to /api/express/shipping/track and keeps parcel without ACCOUNT_EXPIRED
  const fallbackPaths = [];
  const mockNotFound = async (url) => {
    const u = new URL(String(url));
    fallbackPaths.push(u.pathname + u.search);
    if (u.pathname.includes('bind/mobile/station/package')) {
      return new Response(JSON.stringify({ success: true, error_code: '0' }), { status: 200 });
    }
    if (u.pathname.includes('station/package')) {
      return new Response(
        JSON.stringify({
          success: true,
          error_code: '0',
          result: {
            combine_list: [
              {
                company_name: '西街多多驿站',
                combine_track_list: [
                  { order_sn: 'ORD-1002', shipping_id: 132, source_type: 12, tracking_number: 'YT9988776655443', pick_code: '88-1-09' },
                ],
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (u.pathname === '/api/express/dsd/trackbox/shipping/track') {
      return new Response(JSON.stringify({ error_code: '40001', error_msg: '查询的轨迹信息不存在' }), { status: 200 });
    }
    if (u.pathname === '/api/express/shipping/track') {
      return new Response(
        JSON.stringify({
          shipping: { shipping_name: '圆通速递', traces: [{ timestamp: 1733040500, info: '快件已到达驿站' }] },
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  };

  const resFallback = await collectPddStation('PDDAccessToken=tok; pdd_user_id=123', { fetchImpl: mockNotFound });
  assert.equal(resFallback.parcels.length, 1);
  assert.equal(resFallback.parcels[0].pickupCode, '88-1-09');
  assert.ok(fallbackPaths.some((p) => p.startsWith('/api/express/shipping/track?tracking_number=YT9988776655443&entry_source=9')));

  // Real session expiry 40001 still throws ACCOUNT_EXPIRED
  const mockExpired = async () =>
    new Response(JSON.stringify({ success: false, error_code: '40001', error_msg: '会话已过期' }), { status: 200 });
  await assert.rejects(() => collectPddStation('PDDAccessToken=tok; pdd_user_id=123', { fetchImpl: mockExpired }), {
    code: 'ACCOUNT_EXPIRED',
  });
});
