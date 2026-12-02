import {
  carrierKey,
  carrierDisplayName,
  extractEmbeddedAltWaybills,
  normalizeCarrier,
  normalizeWaybill,
  preferPrimaryWaybill,
} from './carrier.mjs';
import {
  PRIORITY_PICKUP_PLATFORMS,
  PRIORITY_PRODUCT_PLATFORMS,
  cleanPickupCode,
  normalizeImageUrl,
  normalizeTraceEvents,
} from './models.mjs';
import { cleanStationName, extractStationFromTrace, pickBetterStation } from './station.mjs';
import { deriveParcelStatus } from './status-engine.mjs';

const RECENT_MATCH_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;

function platformRank(platform, priorityList) {
  const idx = priorityList.indexOf(platform);
  return idx === -1 ? priorityList.length + 1 : idx;
}

/**
 * Return true if `candidate` matches `fullOrOther` where at least one is a `*`-masked waybill
 * (e.g. `YT12*******5678` vs `YT1234567895678`).
 * Requires at least 6 visible alphanumeric characters and matching prefix + suffix.
 */
export function maskedTrackingMatches(rawA, rawB) {
  const a = normalizeWaybill(rawA);
  const b = normalizeWaybill(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  const aMasked = a.includes('*');
  const bMasked = b.includes('*');
  if (aMasked === bMasked) return false;

  const masked = aMasked ? a : b;
  const full = aMasked ? b : a;
  if (full.includes('*') || full.length < 8) return false;

  const visibleCount = masked.replace(/\*/g, '').length;
  if (visibleCount < 6) return false;

  const parts = masked.split(/\*+/);
  if (parts.length !== 2) return false;
  const [prefix, suffix] = parts;
  if (prefix.length < 2 && suffix.length < 4) return false;
  if (full.length < prefix.length + suffix.length) return false;
  if (masked.length > full.length + 2) return false;
  return full.startsWith(prefix) && full.endsWith(suffix);
}

function compatibleCarriers(aCarrier, bCarrier) {
  const ka = carrierKey(aCarrier);
  const kb = carrierKey(bCarrier);
  if (!ka || !kb) return true;
  return ka === kb;
}

/**
 * Collect all normalized waybill & order-ID identifiers associated with a parcel or incoming record.
 */
export function collectParcelIdentifiers(record) {
  if (!record || typeof record !== 'object') return [];
  const raw = [
    record.waybillNo,
    ...(Array.isArray(record.altWaybills) ? record.altWaybills : []),
    ...extractEmbeddedAltWaybills(record.sourceKey),
    ...(Array.isArray(record.sources) ? record.sources.flatMap((s) => extractEmbeddedAltWaybills(s?.sourceKey)) : []),
  ];
  return [...new Set(raw.map(normalizeWaybill).filter(Boolean))];
}

/**
 * Find the matching existing parcel in the unified pool for an incoming record.
 * Order of precedence:
 * 1. Same platform + accountId + sourceKey (authoritative source update)
 * 2. Exact normalized waybill or cross-channel alias/order-ID match (active or recent <= 45d)
 * 3. Unique masked-waybill match with compatible carrier
 */
export function findMatchingParcel(existingParcels, incoming, now = Date.now()) {
  if (!Array.isArray(existingParcels) || !incoming) return null;
  const srcKey = String(incoming.sourceKey || '').trim();
  const accountId = String(incoming.accountId || '').trim();
  const platform = String(incoming.platform || '').trim();

  if (srcKey && platform) {
    const bySource = existingParcels.find(
      (p) =>
        !p.deleted &&
        Array.isArray(p.sources) &&
        p.sources.some((s) => s.platform === platform && (!accountId || s.accountId === accountId) && s.sourceKey === srcKey),
    );
    if (bySource) return bySource;
  }

  const incomingIds = collectParcelIdentifiers(incoming);
  if (!incomingIds.length) return null;
  const waybill = normalizeWaybill(incoming.waybillNo);

  const eligible = existingParcels.filter(
    (p) => !p.deleted && (p.status !== 'picked' || now - (p.updatedAt || 0) <= RECENT_MATCH_WINDOW_MS),
  );

  // Exact full-waybill match (ignoring masked)
  if (waybill && !waybill.includes('*')) {
    const exactMatches = eligible.filter(
      (p) => normalizeWaybill(p.waybillNo) === waybill && compatibleCarriers(p.carrierKey || p.carrier, incoming.carrier),
    );
    if (exactMatches.length === 1) return exactMatches[0];
    if (exactMatches.length > 1) {
      return exactMatches.find((p) => p.status !== 'picked') || exactMatches[0];
    }
  }

  // Cross-identifier match (e.g. JD waybill + JD orderId matching Mi aggregator's JD orderId)
  const unmaskedLongIncoming = incomingIds.filter((id) => !id.includes('*') && id.length >= 8);
  if (unmaskedLongIncoming.length) {
    const aliasMatches = eligible.filter((p) => {
      if (!compatibleCarriers(p.carrierKey || p.carrier, incoming.carrier)) return false;
      const targetIds = collectParcelIdentifiers(p).filter((id) => !id.includes('*') && id.length >= 8);
      return unmaskedLongIncoming.some((id) => targetIds.includes(id));
    });
    if (aliasMatches.length === 1) return aliasMatches[0];
    if (aliasMatches.length > 1) {
      return aliasMatches.find((p) => p.status !== 'picked') || aliasMatches[0];
    }
  }

  if (!waybill) return null;

  // Masked-waybill match: must match strictly 1 active/recent parcel to avoid false merges
  const maskedCandidates = eligible.filter((p) => {
    const existingWaybill = normalizeWaybill(p.waybillNo);
    if (!existingWaybill) return false;
    if (waybill.includes('*') && existingWaybill === waybill) return compatibleCarriers(p.carrierKey || p.carrier, incoming.carrier);
    return maskedTrackingMatches(waybill, existingWaybill) && compatibleCarriers(p.carrierKey || p.carrier, incoming.carrier);
  });

  if (maskedCandidates.length === 1) return maskedCandidates[0];
  return null;
}

/**
 * Merge an incoming parcel observation into an existing unified parcel (or create a fresh one).
 * Pure function: returns `{ parcel, isNew, newlyArrived, newlyCoded }`.
 */
export function mergeParcel(existing, incoming, { now = Date.now() } = {}) {
  const incomingWaybill = normalizeWaybill(incoming.waybillNo);
  const existingWaybill = existing ? normalizeWaybill(existing.waybillNo) : '';

  // Prefer unmasked full tracking number and carrier-prefixed waybill over pure numeric order ID
  const finalWaybill = preferPrimaryWaybill(existingWaybill, incomingWaybill);
  const altWaybills = [
    ...new Set(
      [...collectParcelIdentifiers(existing), ...collectParcelIdentifiers(incoming)].filter(
        (id) => id !== finalWaybill && !id.includes('*') && id.length >= 8,
      ),
    ),
  ].slice(0, 16);

  const { carrierKey: resolvedCarrierKey, carrierName: resolvedCarrierName } = normalizeCarrier(
    incoming.carrier || existing?.carrierName || existing?.carrierKey,
    finalWaybill,
  );
  const finalCarrierKey = existing?.carrierKey || resolvedCarrierKey;
  const finalCarrierName =
    existing?.carrierKey && existing.carrierName
      ? existing.carrierName
      : resolvedCarrierName || carrierDisplayName(finalCarrierKey);

  // Merge sources list
  const sources = Array.isArray(existing?.sources) ? existing.sources.map((s) => ({ ...s })) : [];
  const nextSource = {
    platform: String(incoming.platform || 'manual'),
    accountId: String(incoming.accountId || ''),
    accountLabel: String(incoming.accountLabel || ''),
    sourceKey: String(incoming.sourceKey || `${incoming.platform || 'manual'}:${finalWaybill || now}`),
    hasCode: Boolean(cleanPickupCode(incoming.pickupCode)),
    station: cleanStationName(incoming.station || ''),
    productTitle: String(incoming.productTitle || '').trim(),
    status: String(incoming.platformStatus || ''),
    updatedAt: now,
  };
  const existingSrcIdx = sources.findIndex(
    (s) => s.platform === nextSource.platform && s.accountId === nextSource.accountId && s.sourceKey === nextSource.sourceKey,
  );
  if (existingSrcIdx >= 0) {
    sources[existingSrcIdx] = { ...sources[existingSrcIdx], ...nextSource };
  } else {
    sources.push(nextSource);
  }

  // Pick best product title & image based on source platform priority
  let bestTitle = String(existing?.productTitle || '').trim();
  let bestTitlePlatform = existing?.productSource || '';
  const incTitle = String(incoming.productTitle || '').trim();
  if (incTitle) {
    if (
      !bestTitle ||
      platformRank(nextSource.platform, PRIORITY_PRODUCT_PLATFORMS) <=
        platformRank(bestTitlePlatform, PRIORITY_PRODUCT_PLATFORMS)
    ) {
      bestTitle = incTitle.slice(0, 200);
      bestTitlePlatform = nextSource.platform;
    }
  }

  let bestImage = normalizeImageUrl(existing?.productImage || '');
  const incImage = normalizeImageUrl(incoming.productImage || '');
  if (incImage && (!bestImage || platformRank(nextSource.platform, PRIORITY_PRODUCT_PLATFORMS) <= platformRank(bestTitlePlatform, PRIORITY_PRODUCT_PLATFORMS))) {
    bestImage = incImage;
  }

  // Pick best pickup code & station based on aggregator/station priority
  const incCode = cleanPickupCode(incoming.pickupCode);
  const oldCode = cleanPickupCode(existing?.pickupCode || '');
  let finalCode = oldCode;
  let codeSource = existing?.codeSource || '';
  if (incCode) {
    const preferIncCode =
      !oldCode ||
      platformRank(nextSource.platform, PRIORITY_PICKUP_PLATFORMS) <=
        platformRank(codeSource, PRIORITY_PICKUP_PLATFORMS);
    if (preferIncCode) {
      finalCode = incCode;
      codeSource = nextSource.platform;
    }
  }

  const mergedEvents = normalizeTraceEvents([
    ...(Array.isArray(incoming.events) ? incoming.events : []),
    ...(Array.isArray(existing?.events) ? existing.events : []),
  ]);

  const incStation = cleanStationName(incoming.station || '') || extractStationFromTrace(mergedEvents);
  const preferIncStation =
    platformRank(nextSource.platform, PRIORITY_PICKUP_PLATFORMS) <=
    platformRank(codeSource, PRIORITY_PICKUP_PLATFORMS);
  const finalStation = pickBetterStation(existing?.station || '', incStation, preferIncStation);

  const hasActiveStationCode = sources.some(
    (s) => ['cainiao', 'fengchao', 'pdd', 'mi'].includes(s.platform) && s.hasCode,
  );

  const { status: nextStatus, exception } = deriveParcelStatus({
    platformStatus: incoming.platformStatus,
    events: mergedEvents,
    pickupCode: finalCode,
    picked: Boolean(existing?.picked),
    hasActiveStationCode,
    currentStatus: existing?.status || 'pending',
    exceptionHint: Boolean(incoming.exception),
  });

  const arrivalAt =
    existing?.arrivalAt ||
    (nextStatus === 'arrived'
      ? Number(incoming.arrivalAt) || mergedEvents.find((e) => e.time > 0)?.time || now
      : 0);

  const parcel = {
    id: existing?.id || String(incoming.id || ''),
    waybillNo: finalWaybill,
    altWaybills,
    carrierKey: finalCarrierKey,
    carrierName: finalCarrierName || '快递',
    status: nextStatus,
    exception,
    pickupCode: finalCode,
    codeSource,
    station: finalStation,
    productTitle: bestTitle,
    productImage: bestImage,
    productSource: bestTitlePlatform,
    recipientPhoneTail: String(incoming.recipientPhoneTail || existing?.recipientPhoneTail || '').slice(-4),
    note: String(existing?.note || incoming.note || '').slice(0, 200),
    picked: Boolean(existing?.picked),
    pickedAt: existing?.pickedAt || 0,
    hidden: Boolean(existing?.hidden),
    deleted: Boolean(existing?.deleted),
    arrivalAt,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    events: mergedEvents,
    sources,
  };

  const prevStatus = existing?.status || '';
  const newlyArrived = !parcel.picked && nextStatus === 'arrived' && prevStatus !== 'arrived';
  const newlyCoded = !parcel.picked && Boolean(finalCode) && finalCode !== oldCode;

  return {
    parcel,
    isNew: !existing,
    newlyArrived,
    newlyCoded,
  };
}
