// api/review-images.js
//
// Mga larawan lang ng reviews (para sa image carousel sa modal).
// Hiwalay ito sa /api/all-reviews para magaan ang bawat endpoint.
//
// Query params:
//   per_page             - ilang image kada page (default 20, max 50)
//   page                 - page number (default 1)
//   product_external_id  - Shopify product ID (optional)
//
// Response:
//   { current_page, per_page, images: [{ review_id, url, thumb }], has_more }

const JUDGEME_API_BASE = 'https://judge.me/api/v1';
const API_TOKEN = process.env.JUDGEME_PRIVATE_API_TOKEN;
const SHOP_DOMAIN = process.env.JUDGEME_SHOP_DOMAIN;

const DEFAULT_PER_PAGE = 20;
const MAX_PER_PAGE = 50;
const MAX_EXTERNAL_ID_LENGTH = 64;

// Walang photo filter ang Judge.me, kaya tayo ang nag-i-scan ng reviews nila
// (pinakabago muna) at kinukuha ang mga may larawan.
const SCAN_PER_PAGE = 100;     // laki ng bawat Judge.me page
const SCAN_CONCURRENCY = 3;    // ilang Judge.me page ang sabay na kinukuha
const MAX_SCAN_PAGES = 30;     // limit: 30 x 100 = pinakabagong 3,000 reviews
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minuto
const MAX_CACHE_ENTRIES = 50;

// Mga website na puwedeng tumawag sa API (walang "/" sa dulo).
const ALLOWED_ORIGINS = [
  'https://www.nolters.com',
  'https://nolters.com',
  'http://127.0.0.1:9292', // shopify theme dev
  'http://localhost:9292',
];

const JUDGEME_HEADERS = {
  'Accept': 'application/json',
  'X-Api-Token': API_TOKEN,
};

function firstValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function toPositiveInt(value, fallback) {
  const n = Number.parseInt(firstValue(value), 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

async function resolveInternalProductId(externalId) {
  if (!externalId) return null;

  try {
    const lookupUrl = new URL(`${JUDGEME_API_BASE}/products/-1`);
    lookupUrl.searchParams.set('shop_domain', SHOP_DOMAIN);
    lookupUrl.searchParams.set('external_id', externalId);

    const res = await fetch(lookupUrl.toString(), {
      method: 'GET',
      headers: JUDGEME_HEADERS,
    });

    if (!res.ok) {
      console.warn('Judge.me product lookup failed:', res.status);
      return null;
    }

    const data = await res.json();
    return data?.product?.id ?? data?.id ?? null;
  } catch (err) {
    console.warn('Judge.me product lookup error:', err);
    return null;
  }
}

async function fetchJudgeMeReviews(page, internalProductId) {
  const url = new URL(`${JUDGEME_API_BASE}/reviews`);
  url.searchParams.set('shop_domain', SHOP_DOMAIN);
  url.searchParams.set('per_page', String(SCAN_PER_PAGE));
  url.searchParams.set('page', String(page));
  if (internalProductId) url.searchParams.set('product_id', internalProductId);

  const response = await fetch(url.toString(), { method: 'GET', headers: JUDGEME_HEADERS });

  if (!response.ok) {
    const errorText = await response.text();
    console.error('Judge.me API error:', response.status, errorText);
    const err = new Error('Judge.me request failed');
    err.status = response.status;
    throw err;
  }

  const data = await response.json();
  return Array.isArray(data.reviews) ? data.reviews : [];
}

// Kinukuha lang ang URL ng larawan — walang pangalan, email, o iba pang data.
function extractImages(review) {
  if (review.published === false || review.hidden === true || review.curated === 'spam') {
    return [];
  }

  const images = [];
  for (const p of review.pictures || []) {
    if (p.hidden) continue;
    const urls = p.urls || {};
    const url = urls.original || urls.huge || urls.standard;
    if (!url) continue;
    images.push({
      review_id: review.id,
      url,
      thumb: urls.small || urls.compact || url,
    });
  }
  return images;
}

// ---------- Cache (sa loob ng warm na serverless instance) ----------
// Para hindi na uulitin ang pag-scan mula page 1 sa bawat request:
// itinatabi ang mga nakuhang larawan at kung saan huling huminto ang scan.
const scanCache = new Map();

function getScanState(key) {
  const now = Date.now();
  let state = scanCache.get(key);

  if (!state || state.expiresAt < now) {
    if (scanCache.size >= MAX_CACHE_ENTRIES) {
      scanCache.delete(scanCache.keys().next().value);
    }
    state = {
      images: [],
      seen: new Set(),
      nextPage: 1,
      exhausted: false,
      pending: null,
      expiresAt: now + CACHE_TTL_MS,
    };
    scanCache.set(key, state);
  }

  return state;
}

async function scanNextBatch(state, internalProductId) {
  const pageNumbers = Array.from({ length: SCAN_CONCURRENCY }, (_, i) => state.nextPage + i);

  const batches = await Promise.all(
    pageNumbers.map((p) => fetchJudgeMeReviews(p, internalProductId))
  );

  // Sunod-sunod ang pagproseso para pareho ang ayos (pinakabago muna)
  for (const raw of batches) {
    for (const review of raw) {
      for (const img of extractImages(review)) {
        if (state.seen.has(img.url)) continue;
        state.seen.add(img.url);
        state.images.push(img);
      }
    }
    if (raw.length < SCAN_PER_PAGE) {
      state.exhausted = true;
      break;
    }
  }

  state.nextPage += SCAN_CONCURRENCY;
}

// Tinitiyak na may sapat na larawan sa cache. Kung may ibang request nang nag-i-scan,
// hinihintay ito at hindi na nagpapadala ng doble.
async function ensureImages(state, internalProductId, needed) {
  while (
    state.images.length < needed &&
    !state.exhausted &&
    state.nextPage <= MAX_SCAN_PAGES
  ) {
    if (!state.pending) {
      state.pending = scanNextBatch(state, internalProductId).finally(() => {
        state.pending = null;
      });
    }
    await state.pending;
  }
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Vary', 'Origin');

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const perPage = Math.min(toPositiveInt(req.query.per_page, DEFAULT_PER_PAGE), MAX_PER_PAGE);
  const page = toPositiveInt(req.query.page, 1);

  let productExternalId = firstValue(req.query.product_external_id);
  if (productExternalId !== undefined) {
    productExternalId = String(productExternalId).trim();
    if (productExternalId.length > MAX_EXTERNAL_ID_LENGTH) {
      return res.status(400).json({ error: 'Invalid product_external_id' });
    }
  }

  const internalProductId = await resolveInternalProductId(productExternalId);

  // Kapag hindi nahanap ang product, huwag ibalik ang larawan ng buong store.
  if (productExternalId && !internalProductId) {
    return res.status(200).json({ current_page: page, per_page: perPage, images: [], has_more: false });
  }

  try {
    const start = (page - 1) * perPage;
    const needed = start + perPage + 1; // +1 para malaman kung may susunod pa

    const state = getScanState(internalProductId ? `p:${internalProductId}` : 'store');
    await ensureImages(state, internalProductId, needed);

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
    return res.status(200).json({
      current_page: page,
      per_page: perPage,
      images: state.images.slice(start, start + perPage),
      has_more: state.images.length > start + perPage,
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: 'Failed to fetch reviews from Judge.me' });
    }
    console.error('Proxy error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}