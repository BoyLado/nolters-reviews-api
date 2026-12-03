// api/all-reviews.js
//
// Lahat ng star rating (1 to 5) ay ibinabalik. Tinatanggal ang private data.

const JUDGEME_API_BASE = 'https://judge.me/api/v1';
const API_TOKEN = process.env.JUDGEME_PRIVATE_API_TOKEN;
const SHOP_DOMAIN = process.env.JUDGEME_SHOP_DOMAIN;

const DEFAULT_PER_PAGE = 10;
const MAX_PER_PAGE = 100;
const MAX_EXTERNAL_ID_LENGTH = 64;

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

// Kung inulit ang query param (?page=1&page=2), array ang lalabas — kunin ang una.
function firstValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

// Gawing positive integer; kung hindi valid, ibalik ang fallback.
function toPositiveInt(value, fallback) {
  const n = Number.parseInt(firstValue(value), 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;

  // Payagan ang Shopify preview / myshopify domains kung kailangan sa testing
  try {
    const { hostname, protocol } = new URL(origin);
    if (
      protocol === 'https:' &&
      (hostname.endsWith('.myshopify.com') || hostname.endsWith('.shopifypreview.com'))
    ) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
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

async function fetchTotalCount(internalProductId) {
  try {
    const countUrl = new URL(`${JUDGEME_API_BASE}/reviews/count`);
    countUrl.searchParams.set('shop_domain', SHOP_DOMAIN);
    if (internalProductId) countUrl.searchParams.set('product_id', internalProductId);

    const countRes = await fetch(countUrl.toString(), {
      method: 'GET',
      headers: JUDGEME_HEADERS,
    });

    if (!countRes.ok) return null;

    const countData = await countRes.json();
    return typeof countData.count === 'number' ? countData.count : null;
  } catch (countErr) {
    console.warn('Judge.me count fetch failed:', countErr);
    return null;
  }
}

// Pangalan lang ng reviewer ang inilalabas — walang email, phone, o IP.
// Ang hidden/unpublished/spam ay walang laman, pero nananatili sa listahan
// para hindi magulo ang pagination.
function sanitizeReview(r) {
  if (r.published === false || r.hidden === true || r.curated === 'spam') {
    return {
      id: r.id,
      rating: r.rating,
      product_external_id: r.product_external_id,
      published: false,
      hidden: true,
    };
  }

  const { ip_address, reviewer, pictures, ...rest } = r;

  return {
    ...rest,
    reviewer: { name: reviewer?.name },
    pictures: (pictures || []).filter((p) => !p.hidden),
  };
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  // Para hiwalay ang cache kada origin
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // --- Validation ng query params ---
  const perPage = Math.min(toPositiveInt(req.query.per_page, DEFAULT_PER_PAGE), MAX_PER_PAGE);
  const page = toPositiveInt(req.query.page, 1);
  const includeTotal = firstValue(req.query.include_total) === 'true';

  let productExternalId = firstValue(req.query.product_external_id);
  if (productExternalId !== undefined) {
    productExternalId = String(productExternalId).trim();
    if (productExternalId.length > MAX_EXTERNAL_ID_LENGTH) {
      return res.status(400).json({ error: 'Invalid product_external_id' });
    }
  }

  const internalProductId = await resolveInternalProductId(productExternalId);

  // Kapag hindi nahanap ang product, huwag ibalik ang reviews ng buong store.
  if (productExternalId && !internalProductId) {
    return res.status(200).json({ current_page: page, per_page: perPage, reviews: [] });
  }

  const url = new URL(`${JUDGEME_API_BASE}/reviews`);
  url.searchParams.set('shop_domain', SHOP_DOMAIN);
  url.searchParams.set('per_page', String(perPage));
  url.searchParams.set('page', String(page));
  if (internalProductId) url.searchParams.set('product_id', internalProductId);

  try {
    // Sabay na tinatawag ang reviews at count para hindi magdagdag ng latency.
    const [response, totalCount] = await Promise.all([
      fetch(url.toString(), { method: 'GET', headers: JUDGEME_HEADERS }),
      includeTotal ? fetchTotalCount(internalProductId) : Promise.resolve(null),
    ]);

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Judge.me API error:', response.status, errorText);
      return res.status(response.status).json({
        error: 'Failed to fetch reviews from Judge.me',
      });
    }

    const data = await response.json();

    data.reviews = Array.isArray(data.reviews) ? data.reviews.map(sanitizeReview) : [];

    if (totalCount !== null) {
      data.total_count = totalCount;
    }

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
    return res.status(200).json(data);
  } catch (error) {
    console.error('Proxy error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}