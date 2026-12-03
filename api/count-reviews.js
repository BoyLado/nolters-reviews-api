// api/all-reviews.js
//
// Bilang lang ng reviews ang ibinabalik: { "count": 123 }

const JUDGEME_API_BASE = 'https://judge.me/api/v1';
const API_TOKEN = process.env.JUDGEME_PRIVATE_API_TOKEN;
const SHOP_DOMAIN = process.env.JUDGEME_SHOP_DOMAIN;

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

// Rating ay dapat 1–5 lang; kung hindi valid, ibalik ang null.
function toRating(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : null;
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

async function fetchTotalCount(internalProductId, rating) {
  try {
    const countUrl = new URL(`${JUDGEME_API_BASE}/reviews/count`);
    countUrl.searchParams.set('shop_domain', SHOP_DOMAIN);
    if (internalProductId) countUrl.searchParams.set('product_id', internalProductId);

    if (rating) countUrl.searchParams.set('rating', String(rating));

    const countRes = await fetch(countUrl.toString(), {
      method: 'GET',
      headers: JUDGEME_HEADERS,
    });

    if (!countRes.ok) {
      console.error('Judge.me count error:', countRes.status);
      return null;
    }

    const countData = await countRes.json();
    return typeof countData.count === 'number' ? countData.count : null;
  } catch (countErr) {
    console.warn('Judge.me count fetch failed:', countErr);
    return null;
  }
}

// Binibilang ang bawat star rating, saka kinukuha ang weighted average.
async function fetchRatingStats(internalProductId) {
  const stars = [1, 2, 3, 4, 5];
  const [total, ...counts] = await Promise.all([
    fetchTotalCount(internalProductId, null),
    ...stars.map((star) => fetchTotalCount(internalProductId, star)),
  ]);

  if (total === null || counts.includes(null)) return null;

  const rated = counts.reduce((sum, c) => sum + c, 0);

  // Kapag mas malaki ang suma kaysa total, hindi sinunod ang rating filter.
  if (rated > total) {
    console.error('Rating counts do not match total:', counts, total);
    return null;
  }

  const points = counts.reduce((sum, c, i) => sum + c * stars[i], 0);

  return {
    average: rated > 0 ? Math.round((points / rated) * 100) / 100 : 0,
    breakdown: Object.fromEntries(stars.map((star, i) => [star, counts[i]])),
    total,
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

  const rawRating = firstValue(req.query.rating);
  const rating = toRating(rawRating);
  if (rawRating !== undefined && rawRating !== '' && rating === null) {
    return res.status(400).json({ error: 'rating must be an integer from 1 to 5' });
  }

  let productExternalId = firstValue(req.query.product_external_id);
  if (productExternalId !== undefined) {
    productExternalId = String(productExternalId).trim();
    if (productExternalId.length > MAX_EXTERNAL_ID_LENGTH) {
      return res.status(400).json({ error: 'Invalid product_external_id' });
    }
  }

  const internalProductId = await resolveInternalProductId(productExternalId);

  const includeAverage = firstValue(req.query.include_average) === 'true';

  // Kapag hindi nahanap ang product, 0 ang bilang (hindi ang bilang ng buong store).
  if (productExternalId && !internalProductId) {
    return res.status(200).json(
      includeAverage
        ? { count: 0, average: 0, breakdown: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } }
        : { count: 0 }
    );
  }

  if (includeAverage) {
    const stats = await fetchRatingStats(internalProductId);
    if (!stats) {
      return res.status(502).json({ error: 'Failed to compute average rating' });
    }

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
    return res.status(200).json({
      count: rating ? stats.breakdown[rating] : stats.total,
      average: stats.average,
      breakdown: stats.breakdown,
    });
  }

  const count = await fetchTotalCount(internalProductId, rating);

  if (count === null) {
    return res.status(502).json({ error: 'Failed to fetch review count from Judge.me' });
  }

  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
  return res.status(200).json({ count });
}