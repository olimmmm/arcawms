import type { VercelRequest, VercelResponse } from '@vercel/node';

const GITHUB_API_URL = 'https://api.github.com';
const GIST_FILENAME = 'arcawms_store.json';
const GIST_DESCRIPTION = 'ArcaWMS Cloud Storage Backup (Do not delete)';

let cachedGistId: string | null = (process.env.GIST_ID || '').trim() || null;

function cleanAscii(val: any): string {
  if (!val || typeof val !== 'string') return '';
  return val.replace(/[^\x21-\x7E]/g, '').trim();
}

function getToken(req?: any): string {
  let token = '';
  const auth = req?.headers?.authorization || req?.headers?.Authorization;
  if (auth && typeof auth === 'string' && auth.startsWith('Bearer ')) {
    token = auth.substring(7).trim();
  } else if (req?.query?.token && typeof req.query.token === 'string') {
    token = req.query.token.trim();
  } else if (req?.body?.token && typeof req.body.token === 'string') {
    token = req.body.token.trim();
  } else {
    token = (process.env.GITHUB_TOKEN || process.env.GITHUB_GIST_TOKEN || '').trim();
  }
  return cleanAscii(token);
}

function getCustomGistId(req?: any): string | null {
  let id = '';
  const headerId = req?.headers?.['x-gist-id'];
  if (headerId && typeof headerId === 'string' && headerId.trim()) {
    id = headerId.trim();
  } else if (req?.query?.gistId && typeof req.query.gistId === 'string') {
    id = req.query.gistId.trim();
  } else if (req?.body?.gistId && typeof req.body.gistId === 'string') {
    id = req.body.gistId.trim();
  } else {
    id = (process.env.GIST_ID || '').trim();
  }

  const cleaned = cleanAscii(id);
  if (!cleaned) return cachedGistId;
  const urlMatch = cleaned.match(/gist\.github\.com\/(?:[^/]+\/)?([a-f0-9]+)/i);
  return (urlMatch && urlMatch[1]) ? urlMatch[1] : cleaned;
}

function getHeaders(req?: any): Record<string, string> {
  const token = getToken(req);
  return {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'ArcaWMS-VercelServerless',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

async function getGistId(req?: any): Promise<string | null> {
  const customId = getCustomGistId(req);
  if (customId) return customId;
  if (cachedGistId) return cachedGistId;
  const token = getToken(req);
  if (!token) return null;

  try {
    const listRes = await fetch(`${GITHUB_API_URL}/gists?per_page=100`, {
      headers: getHeaders(req)
    });

    if (listRes.ok) {
      const gists: any[] = await listRes.json();
      const existing = gists.find(g =>
        g.description === GIST_DESCRIPTION || (g.files && g.files[GIST_FILENAME])
      );
      if (existing) {
        cachedGistId = existing.id;
        return cachedGistId;
      }
    }
  } catch (err) {
    console.error('[revisions] Error resolving Gist ID:', err);
  }
  return null;
}

function applyDeltasToSnapshot(store: any, deltas: any[]): void {
  if (!store || !Array.isArray(store.instances) || !Array.isArray(deltas) || deltas.length === 0) return;
  const instMap = new Map<string, any>(store.instances.map((i: any) => [i.instance_id, i]));
  const listMap = new Map<string, any>((store.custom_lists || []).map((l: any) => [l.id, l]));
  const cardMap = new Map<string, any>((store.cards || []).map((c: any) => [c.oracle_id, c]));

  for (const delta of deltas) {
    if (delta.instances?.delete && Array.isArray(delta.instances.delete)) {
      for (const id of delta.instances.delete) instMap.delete(id);
    }
    if (delta.instances?.upsert && Array.isArray(delta.instances.upsert)) {
      for (const inst of delta.instances.upsert) {
        if (inst && inst.instance_id) instMap.set(inst.instance_id, inst);
      }
    }
    if (delta.lists?.delete && Array.isArray(delta.lists.delete)) {
      for (const id of delta.lists.delete) listMap.delete(id);
    }
    if (delta.lists?.upsert && Array.isArray(delta.lists.upsert)) {
      for (const list of delta.lists.upsert) {
        if (list && list.id) listMap.set(list.id, list);
      }
    }
    if (delta.cards && Array.isArray(delta.cards)) {
      for (const c of delta.cards) {
        if (c && c.oracle_id) cardMap.set(c.oracle_id, c);
      }
    }
    if (delta.settings && typeof delta.settings === 'object') {
      store.settings = { ...(store.settings || {}), ...delta.settings };
    }
    if (delta.timestamp && delta.timestamp > (store.timestamp || 0)) {
      store.timestamp = delta.timestamp;
    }
  }

  store.instances = Array.from(instMap.values());
  store.custom_lists = Array.from(listMap.values());
  store.cards = Array.from(cardMap.values());
}

async function readGistFileContent(file: any, req?: any): Promise<string | null> {
  if (!file) return null;
  if (!file.truncated && typeof file.content === 'string') {
    return file.content;
  }
  if (file.raw_url) {
    const rawRes = await fetch(file.raw_url, {
      headers: {
        ...getHeaders(req),
        'Cache-Control': 'no-cache, no-store'
      }
    });
    if (rawRes.ok) {
      return await rawRes.text();
    }
  }
  return typeof file.content === 'string' ? file.content : null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-gist-id');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    if (req.method === 'OPTIONS') {
      return res.status(200).end();
    }

    const token = getToken(req);
    const gistId = await getGistId(req);
    if (!token || !gistId) {
      return res.status(400).json({ error: 'GitHub Gist cloud sync is not configured.' });
    }

    // GET /api/sync/revisions — list recent GitHub Gist revisions with card counts
    if (req.method === 'GET') {
      const page = Math.max(1, parseInt(String(req.query?.page || '1'), 10) || 1);
      const commitsRes = await fetch(`${GITHUB_API_URL}/gists/${gistId}/commits?per_page=12&page=${page}`, {
        headers: {
          ...getHeaders(req),
          'Cache-Control': 'no-cache, no-store'
        }
      });

      if (!commitsRes.ok) {
        const errData: any = await commitsRes.json().catch(() => ({}));
        return res.status(502).json({ error: `Failed to fetch Gist commits (${commitsRes.status}): ${errData?.message || commitsRes.statusText}` });
      }

      const commits: any[] = await commitsRes.json();

      // Inspect metadata for each commit in parallel
      const revisions = await Promise.all(
        commits.map(async (commit) => {
          const sha = commit.version;
          let count: number | null = null;
          let deltaCount = 0;
          let timestamp = commit.committed_at ? new Date(commit.committed_at).getTime() : 0;

          try {
            const revRes = await fetch(`${GITHUB_API_URL}/gists/${gistId}/${sha}`, {
              headers: getHeaders(req)
            });
            if (revRes.ok) {
              const revData = await revRes.json();
              const metaFile = revData.files?.['arcawms_meta.json'];
              if (metaFile?.content) {
                const meta = JSON.parse(metaFile.content);
                if (typeof meta.count === 'number') count = meta.count;
                if (typeof meta.deltaCount === 'number') deltaCount = meta.deltaCount;
                if (typeof meta.timestamp === 'number' && meta.timestamp > 0) timestamp = meta.timestamp;
              } else {
                const storeFile = revData.files?.[GIST_FILENAME];
                if (storeFile?.content && !storeFile.truncated) {
                  const store = JSON.parse(storeFile.content);
                  if (typeof store.count === 'number') count = store.count;
                  else if (Array.isArray(store.instances)) count = store.instances.length;
                }
              }
            }
          } catch {}

          return {
            sha,
            committed_at: commit.committed_at,
            count,
            deltaCount,
            timestamp
          };
        })
      );

      return res.status(200).json({ gistId, page, revisions });
    }

    // POST /api/sync/revisions — restore a specific revision SHA as the active cloud store
    if (req.method === 'POST') {
      let bodyData = req.body;
      if (typeof bodyData === 'string') {
        try {
          bodyData = JSON.parse(bodyData);
        } catch {}
      }

      const sha = cleanAscii(bodyData?.sha || '');
      if (!sha) {
        return res.status(400).json({ success: false, error: 'Missing revision SHA' });
      }

      const revRes = await fetch(`${GITHUB_API_URL}/gists/${gistId}/${sha}`, {
        headers: {
          ...getHeaders(req),
          'Cache-Control': 'no-cache, no-store'
        }
      });

      if (!revRes.ok) {
        const errData: any = await revRes.json().catch(() => ({}));
        return res.status(502).json({ success: false, error: `Could not load revision ${sha.slice(0, 7)}: ${errData?.message || revRes.statusText}` });
      }

      const revGist = await revRes.json();
      const storeFile = revGist.files?.[GIST_FILENAME];
      const storeText = await readGistFileContent(storeFile, req);

      if (!storeText) {
        return res.status(404).json({ success: false, error: 'No arcawms_store.json found in this revision.' });
      }

      let store = JSON.parse(storeText);

      // Decompress Base64 Gzip container if needed
      if (store && store.compressed && store.data) {
        const rawBuffer = Buffer.from(store.data, 'base64');
        const decompStream = new Blob([rawBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
        const decompText = await new Response(decompStream).text();
        store = JSON.parse(decompText);
      }

      if (!store || !Array.isArray(store.instances)) {
        return res.status(400).json({ success: false, error: 'Revision does not contain valid card instances.' });
      }

      // Merge any rolling deltas that existed at that exact revision so zero edits are lost!
      const deltasFile = revGist.files?.['arcawms_deltas.json'];
      const deltasText = await readGistFileContent(deltasFile, req);
      if (deltasText) {
        try {
          const deltas = JSON.parse(deltasText);
          if (Array.isArray(deltas) && deltas.length > 0) {
            const storeTs = store.timestamp || store.last_updated || 0;
            const pendingDeltas = deltas.filter((d: any) => (d.timestamp || 0) > storeTs);
            if (pendingDeltas.length > 0) {
              applyDeltasToSnapshot(store, pendingDeltas);
            }
          }
        } catch {}
      }

      // Security hygiene: never persist credentials into Gist
      if (store.settings && typeof store.settings === 'object') {
        const { githubToken, gistId: _gId, token: _t, ...safeSettings } = store.settings;
        store.settings = safeSettings;
      }

      const newTs = Date.now();
      store.timestamp = newTs;
      store.last_updated = newTs;
      const count = store.instances.length;

      const metaContent = JSON.stringify({
        timestamp: newTs,
        count,
        deltaCount: 0,
        restored_from_sha: sha,
        updated_at: new Date().toISOString()
      });

      const rawString = JSON.stringify(store);
      let storeContent: string;
      if (rawString.length > 50 * 1024) {
        const stream = new Blob([rawString]).stream().pipeThrough(new CompressionStream('gzip'));
        const buffer = await new Response(stream).arrayBuffer();
        const base64 = Buffer.from(buffer).toString('base64');
        storeContent = JSON.stringify({
          compressed: true,
          data: base64,
          timestamp: newTs,
          count
        });
      } else {
        storeContent = rawString;
      }

      const patchRes = await fetch(`${GITHUB_API_URL}/gists/${gistId}`, {
        method: 'PATCH',
        headers: getHeaders(req),
        body: JSON.stringify({
          description: GIST_DESCRIPTION,
          files: {
            'arcawms_meta.json': { content: metaContent },
            'arcawms_deltas.json': { content: '[]' },
            [GIST_FILENAME]: { content: storeContent }
          }
        })
      });

      if (!patchRes.ok) {
        const errData: any = await patchRes.json().catch(() => ({}));
        return res.status(502).json({
          success: false,
          error: `GitHub PATCH failed (${patchRes.status}): ${errData?.message || patchRes.statusText}`
        });
      }

      return res.status(200).json({
        success: true,
        count,
        timestamp: newTs,
        restoredFromSha: sha,
        gistId
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err: any) {
    console.error('[revisions] Handler error:', err);
    return res.status(500).json({ success: false, error: err?.message || String(err) });
  }
}
