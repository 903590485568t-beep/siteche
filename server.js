const express = require('express');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const path = require('path');
const AdmZip = require('adm-zip');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Parking/empty site detection keywords (searched in TEXT content only, not raw HTML)
const PARKING_KEYWORDS = [
  // English — domain parking / for sale
  'buy this domain', 'domain for sale', 'this domain is for sale',
  'domain is parked', 'this domain is parked', 'parked domain',
  'domain expired', 'this domain has expired', 'domain name for sale',
  'purchase this domain', 'acquire this domain', 'domain may be for sale',
  'this webpage is parked', 'website is for sale', 'site is for sale',
  'domain parking', 'parked by', 'registrar verified',
  'this domain name has been registered', 'domain has been registered with',
  'owner of this domain has not yet', 'future home of something',
  'this page is provided courtesy of',
  'this domain is registered at', 'claim this domain',
  'domain broker', 'premium domain',
  // Hosting defaults
  'welcome to nginx', 'apache2 default page', 'test page for the apache',
  'default web page', 'default parallels plesk page',
  'congratulations! your new hosting', 'new hosting account',
  'cgi-sys/defaultwebpage',
  // Suspended
  'account suspended', 'account has been suspended',
  'website has been suspended', 'site has been suspended',
  // Russian
  'домен продается', 'домен припаркован', 'домен продаётся',
  'этот домен продаётся', 'домен выставлен на продажу',
  // German
  'domain zu verkaufen', 'diese domain ist zu verkaufen',
  // French
  'domaine à vendre', 'ce domaine est à vendre',
  // Spanish
  'dominio en venta', 'este dominio está en venta',
];

// Known parking/redirect domains
const PARKING_DOMAINS = [
  'sedoparking.com', 'parkingcrew.net', 'bodis.com', 'hugedomains.com',
  'dan.com', 'afternic.com', 'sedo.com', 'godaddy.com/domainfind',
  'domainmarket.com', 'uni-market.com', 'domainlore.com',
  'above.com', 'parkeddomain', 'undeveloped.com',
  'web.archive.org', 'namebright.com', 'dynadot.com',
  'register.com', 'name.com/domain/search', 'porkbun.com',
];

function normalizeUrl(input) {
  let url = input.trim();
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) {
    url = 'http://' + url;
  }
  try {
    new URL(url);
    return url;
  } catch {
    return null;
  }
}

function fetchPage(url, timeout = 15000) {
  return new Promise((resolve) => {
    const parsedUrl = new URL(url);
    const client = parsedUrl.protocol === 'https:' ? https : http;
    const redirectChain = [];

    function doFetch(currentUrl, redirectsLeft) {
      const parsed = new URL(currentUrl);
      const options = {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        timeout: timeout,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9,ru;q=0.8',
        },
      };

      const reqClient = parsed.protocol === 'https:' ? https : http;
      const req = reqClient.request(options, (res) => {
        // Handle redirects
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          redirectChain.push(res.headers.location);
          if (redirectsLeft <= 0) {
            resolve({ error: null, statusCode: res.statusCode, body: '', redirectChain, finalUrl: currentUrl });
            return;
          }
          let nextUrl = res.headers.location;
          if (nextUrl.startsWith('/')) {
            nextUrl = parsed.protocol + '//' + parsed.host + nextUrl;
          }
          res.resume();
          doFetch(nextUrl, redirectsLeft - 1);
          return;
        }

        let body = '';
        let totalLength = 0;
        const MAX_BODY = 500000; // 500KB max

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          totalLength += chunk.length;
          if (totalLength <= MAX_BODY) {
            body += chunk;
          }
        });
        res.on('end', () => {
          resolve({
            error: null,
            statusCode: res.statusCode,
            body: body,
            redirectChain,
            finalUrl: currentUrl,
            headers: res.headers,
          });
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({ error: 'timeout', statusCode: 0, body: '', redirectChain, finalUrl: currentUrl });
      });

      req.on('error', (err) => {
        resolve({ error: err.message, statusCode: 0, body: '', redirectChain, finalUrl: currentUrl });
      });

      req.end();
    }

    doFetch(url, 5);
  });
}

function analyzesite(url, result) {
  // Connection failed
  if (result.error) {
    return { alive: false, reason: `Connection error: ${result.error}` };
  }

  // Bad status codes
  if (result.statusCode >= 500) {
    return { alive: false, reason: `Server error: HTTP ${result.statusCode}` };
  }
  if (result.statusCode === 404) {
    return { alive: false, reason: 'Page not found (404)' };
  }
  if (result.statusCode === 403) {
    return { alive: false, reason: 'Access forbidden (403)' };
  }

  const body = result.body || '';
  const bodyLower = body.toLowerCase();

  // Check if redirected to a parking domain
  for (const redirect of result.redirectChain) {
    const redirectLower = redirect.toLowerCase();
    for (const parkDomain of PARKING_DOMAINS) {
      if (redirectLower.includes(parkDomain)) {
        return { alive: false, reason: `Redirected to parking service: ${parkDomain}` };
      }
    }
  }

  // Check final URL for parking domains
  if (result.finalUrl) {
    const finalLower = result.finalUrl.toLowerCase();
    for (const parkDomain of PARKING_DOMAINS) {
      if (finalLower.includes(parkDomain)) {
        return { alive: false, reason: `Parked at: ${parkDomain}` };
      }
    }
  }

  // Check for meta refresh to parking domains
  const metaRefreshMatch = bodyLower.match(/meta[^>]*http-equiv\s*=\s*["']refresh["'][^>]*content\s*=\s*["'][^"']*url=([^"'\s>]+)/i);
  if (metaRefreshMatch) {
    const refreshUrl = metaRefreshMatch[1];
    for (const parkDomain of PARKING_DOMAINS) {
      if (refreshUrl.includes(parkDomain)) {
        return { alive: false, reason: `Meta refresh to parking: ${parkDomain}` };
      }
    }
  }

  // Extract visible text content (strip scripts, styles, and HTML tags)
  const textContent = body
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const textLower = textContent.toLowerCase();

  // Very empty page
  if (textContent.length < 50) {
    return { alive: false, reason: 'Page is empty or has almost no content' };
  }

  // Check for parking keywords in TEXT content (not raw HTML — avoids placeholder attribute false positives)
  for (const keyword of PARKING_KEYWORDS) {
    if (textLower.includes(keyword)) {
      return { alive: false, reason: `Parking/placeholder detected: "${keyword}"` };
    }
  }

  // Extract title for additional parking checks
  const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].toLowerCase().trim() : '';

  // Title-based parking detection
  const parkingTitles = [
    'domain for sale', 'parked domain', 'buy this domain',
    'domain expired', 'account suspended', 'website suspended',
    'default page', 'coming soon', 'under construction',
  ];
  for (const pt of parkingTitles) {
    if (title.includes(pt)) {
      return { alive: false, reason: `Parking title detected: "${pt}"` };
    }
  }

  // Count unique words — very low word count usually means parked/empty
  const words = textContent.split(/\s+/).filter(w => w.length > 2);
  const uniqueWords = new Set(words.map(w => w.toLowerCase()));

  // Check for meaningful HTML structure
  const hasMeaningfulStructure =
    /<(nav|article|section|main|form|table|footer|header|aside)\b/i.test(body);
  const linkCount = (body.match(/<a\s/gi) || []).length;
  const imageCount = (body.match(/<img\s/gi) || []).length;

  // Very thin page with no structure — likely placeholder
  if (uniqueWords.size < 10 && textContent.length < 300 && !hasMeaningfulStructure) {
    return { alive: false, reason: 'Too little content (likely placeholder)' };
  }

  // If page has minimal content AND no real structure AND few links
  if (!hasMeaningfulStructure && linkCount < 3 && imageCount < 2 && textContent.length < 200) {
    return { alive: false, reason: 'Minimal content and structure (likely placeholder)' };
  }

  return { alive: true, reason: 'Site appears to be a real, working website' };
}

// RDAP lookup for exact creation date (fast for .com/.net via Verisign)
function rdapLookup(domain) {
  const tld = domain.split('.').pop();
  const servers = {
    'com': 'https://rdap.verisign.com/com/v1/domain/',
    'net': 'https://rdap.verisign.com/net/v1/domain/',
    'org': 'https://rdap.org/domain/',
    'info': 'https://rdap.nic.info/domain/',
    'xyz': 'https://rdap.nic.xyz/domain/',
    'io': 'https://rdap.nic.io/domain/',
    'dev': 'https://rdap.nic.dev/domain/',
    'app': 'https://rdap.nic.app/domain/',
    'biz': 'https://rdap.nic.biz/domain/',
  };
  const server = servers[tld];
  if (!server) return Promise.resolve(null); // skip unknown TLDs — don't waste time

  return new Promise((resolve) => {
    const url = server + domain;
    https.get(url, { timeout: 6000, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/rdap+json,application/json' } }, (response) => {
      if (response.statusCode !== 200) { response.resume(); resolve(null); return; }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (c) => { body += c; });
      response.on('end', () => {
        try {
          const data = JSON.parse(body);
          const regEvent = (data.events || []).find(e => e.eventAction === 'registration');
          resolve(regEvent ? regEvent.eventDate : null);
        } catch { resolve(null); }
      });
    }).on('error', () => resolve(null)).on('timeout', function () { this.destroy(); resolve(null); });
  });
}

// Download NRD zip from WhoisDS for a given date
function downloadNRD(date) {
  const b64 = Buffer.from(date + '.zip').toString('base64');
  const url = 'https://www.whoisds.com/whois-database/newly-registered-domains/' + b64 + '/nrd';
  return new Promise((resolve) => {
    https.get(url, { timeout: 30000, headers: { 'User-Agent': 'Mozilla/5.0' } }, (response) => {
      if (response.statusCode !== 200) { response.resume(); resolve([]); return; }
      const chunks = [];
      response.on('data', (c) => chunks.push(c));
      response.on('end', () => {
        try {
          const buf = Buffer.concat(chunks);
          const zip = new AdmZip(buf);
          const entries = zip.getEntries();
          if (entries.length === 0) { resolve([]); return; }
          const text = entries[0].getData().toString('utf8');
          const domains = text.split(/\r?\n/).map(d => d.trim().toLowerCase()).filter(Boolean);
          resolve(domains);
        } catch { resolve([]); }
      });
    }).on('error', () => resolve([])).on('timeout', function () { this.destroy(); resolve([]); });
  });
}

// Domain search: WhoisDS NRD (volume) + RDAP (exact dates for .com/.net)
app.get('/api/search-domains', async (req, res) => {
  const keyword = (req.query.q || '').trim().toLowerCase();
  const days = Math.min(parseInt(req.query.days) || 3, 10);

  if (!keyword || keyword.length < 2) {
    return res.status(400).json({ error: 'Keyword must be at least 2 characters' });
  }
  if (!/^[a-z0-9\-]+$/i.test(keyword)) {
    return res.status(400).json({ error: 'Keyword can only contain letters, numbers, and hyphens' });
  }

  // SSE
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  function send(obj) { res.write('data: ' + JSON.stringify(obj) + '\n\n'); }

  // Phase 1: Download NRD files (extra days to cover WhoisDS lag)
  const extraDays = 2;
  const totalDays = days + extraDays;
  const domainsByDate = new Map(); // domain → nrdDate
  let totalFound = 0;

  for (let i = 0; i < totalDays; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().split('T')[0];

    send({ type: 'status', message: 'Загрузка NRD ' + dateStr + '...' });

    const domains = await downloadNRD(dateStr);
    let dayCount = 0;
    for (const dm of domains) {
      if (dm.includes(keyword) && !domainsByDate.has(dm)) {
        domainsByDate.set(dm, dateStr);
        dayCount++;
      }
    }
    totalFound += dayCount;
    send({ type: 'status', message: dateStr + ': +' + dayCount + ' доменов (всего: ' + totalFound + ')' });
  }

  if (domainsByDate.size === 0) {
    send({ type: 'done', keyword, total: 0, totalAll: 0, results: [] });
    res.end();
    return;
  }

  // Phase 2: RDAP lookups for exact dates (only TLDs with known fast servers)
  const allDomains = [...domainsByDate.keys()];
  const rdapDates = new Map();
  const CONCURRENCY = 30;
  let rdapDone = 0;
  let rdapFound = 0;

  send({ type: 'status', message: 'Получаем точные даты регистрации (' + allDomains.length + ' доменов)...' });

  for (let i = 0; i < allDomains.length; i += CONCURRENCY) {
    const batch = allDomains.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async (domain) => {
      const date = await rdapLookup(domain);
      if (date) {
        rdapDates.set(domain, date);
        rdapFound++;
      }
      rdapDone++;
    }));
    send({ type: 'status', message: 'RDAP: ' + rdapDone + '/' + allDomains.length + ' — найдено ' + rdapFound + ' точных дат' });
  }

  // Build results
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  cutoff.setHours(0, 0, 0, 0);

  const results = [];
  for (const [domain, nrdDate] of domainsByDate.entries()) {
    const rdapISO = rdapDates.get(domain);
    let dateDisplay;
    let sortKey;

    if (rdapISO) {
      // Exact RDAP date — check if within requested period
      const regDate = new Date(rdapISO);
      if (regDate < cutoff) continue; // registered before requested period
      dateDisplay = rdapISO.replace('T', ' ').replace('Z', '').replace(/\.\d+$/, '').substring(0, 19);
      sortKey = dateDisplay;
    } else {
      // No RDAP — use NRD file date as approximate
      const nrd = new Date(nrdDate);
      if (nrd < cutoff) continue;
      dateDisplay = '~' + nrdDate;
      sortKey = nrdDate + ' 00:00:00';
    }

    results.push({ domain, date: dateDisplay, sortKey });
  }

  // Sort: newest first (exact dates first within same day)
  results.sort((a, b) => b.sortKey.localeCompare(a.sortKey));

  const limited = results.slice(0, 1000);
  // Remove sortKey from output
  for (const r of limited) delete r.sortKey;

  send({
    type: 'done',
    keyword,
    total: limited.length,
    totalAll: domainsByDate.size,
    rdapCount: rdapFound,
    results: limited,
  });
  res.end();
});

// SSE endpoint for real-time progress
app.post('/api/check', async (req, res) => {
  const { urls } = req.body;
  if (!urls || !Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ error: 'No URLs provided' });
  }

  // Limit to 500 URLs
  const urlList = urls.slice(0, 500);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const results = [];
  const CONCURRENCY = 10;
  let processed = 0;

  // Process in batches
  for (let i = 0; i < urlList.length; i += CONCURRENCY) {
    const batch = urlList.slice(i, i + CONCURRENCY);
    const batchPromises = batch.map(async (rawUrl) => {
      const url = normalizeUrl(rawUrl);
      if (!url) {
        return { url: rawUrl, alive: false, reason: 'Invalid URL' };
      }

      // Try HTTPS first, then HTTP
      let result = await fetchPage(url.replace(/^http:/, 'https:'));
      if (result.error && url.startsWith('http://')) {
        result = await fetchPage(url);
      }

      const analysis = analyzesite(url, result);
      return {
        url: rawUrl.trim(),
        normalizedUrl: url,
        finalUrl: result.finalUrl || url,
        statusCode: result.statusCode,
        alive: analysis.alive,
        reason: analysis.reason,
      };
    });

    const batchResults = await Promise.all(batchPromises);
    for (const r of batchResults) {
      results.push(r);
      processed++;
      res.write(`data: ${JSON.stringify({ type: 'progress', processed, total: urlList.length, result: r })}\n\n`);
    }
  }

  const alive = results.filter(r => r.alive);
  const dead = results.filter(r => !r.alive);

  res.write(`data: ${JSON.stringify({ type: 'done', total: results.length, alive: alive.length, dead: dead.length, results })}\n\n`);
  res.end();
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
