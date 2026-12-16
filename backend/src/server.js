const express = require('express');
const crypto = require('crypto');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, GetCommand, ScanCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');

const app = express();
app.use(express.json({ limit: '2mb' }));

const PORT = Number(process.env.PORT || 4000);
const REGION = process.env.AWS_REGION || 'ap-southeast-2';
const S3_BUCKET = process.env.S3_BUCKET || 'qrshare-media-934267886860';
const DDB_TABLE = process.env.DDB_TABLE || 'qrshare-main';

const s3 = new S3Client({ region: REGION });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

const SEED_EVENTS = {
  'lumiere-gala-2026': {
    slug: 'lumiere-gala-2026',
    adminPass: 'admin123',
    guestPass: 'guest123',
    quotaGb: 3.5,
    autoExpand: true,
    totalUsers: 20,
    presetTags: ['#MainStage', '#Portraits', '#Backstage', '#AfterHours', '#Editorial'],
    photos: [
      {
        id: 'p1',
        name: 'ATELIER_OPENING_01.jpg',
        s3Key: '',
        url: 'https://images.unsplash.com/photo-1540575467063-178a50c2df87?w=700&q=80',
        tag: '#MainStage',
        timeSlot: 'Evening',
        sizeMb: 4.2,
        reports: 1,
        uploader: 'other',
        hasMe: true
      },
      {
        id: 'p2',
        name: 'EDITORIAL_PORTRAIT_02.jpg',
        s3Key: '',
        url: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=700&q=80',
        tag: '#Portraits',
        timeSlot: 'Evening',
        sizeMb: 3.8,
        reports: 0,
        uploader: 'self',
        hasMe: true
      }
    ]
  }
};

function sanitizeSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'event-space';
}

function normalizeTag(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[^a-zA-Z0-9_#-]/g, '');
  if (!cleaned) return '';
  return cleaned.startsWith('#') ? cleaned : `#${cleaned}`;
}

async function listAllEventsFromDb() {
  const res = await ddb.send(new ScanCommand({ TableName: DDB_TABLE }));
  const items = res.Items || [];
  const events = {};
  for (const item of items) {
    if (item.PK && String(item.PK).startsWith('EVENT#') && item.SK === 'META') {
      const ev = { ...item.data };
      ev.photos = Array.isArray(ev.photos) ? ev.photos : [];
      for (const photo of ev.photos) {
        if (photo.s3Key) {
          photo.url = await getSignedUrl(
            s3,
            new GetObjectCommand({ Bucket: S3_BUCKET, Key: photo.s3Key }),
            { expiresIn: 3600 }
          );
        }
      }
      events[ev.slug] = ev;
    }
  }
  return events;
}

async function saveEventToDb(ev) {
  await ddb.send(new PutCommand({
    TableName: DDB_TABLE,
    Item: {
      PK: `EVENT#${ev.slug}`,
      SK: 'META',
      updatedAt: new Date().toISOString(),
      data: ev
    }
  }));
}

async function ensureSeeded() {
  const current = await listAllEventsFromDb();
  if (Object.keys(current).length === 0) {
    for (const [slug, ev] of Object.entries(SEED_EVENTS)) {
      await saveEventToDb(ev);
      current[slug] = ev;
    }
  }
  return current;
}

async function getEventBySlug(slug) {
  const clean = sanitizeSlug(slug);
  const res = await ddb.send(new GetCommand({
    TableName: DDB_TABLE,
    Key: { PK: `EVENT#${clean}`, SK: 'META' }
  }));
  if (!res.Item || !res.Item.data) return null;
  const ev = { ...res.Item.data };
  ev.photos = Array.isArray(ev.photos) ? ev.photos : [];
  for (const photo of ev.photos) {
    if (photo.s3Key) {
      photo.url = await getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: S3_BUCKET, Key: photo.s3Key }),
        { expiresIn: 3600 }
      );
    }
  }
  return ev;
}

app.get('/api/health', async (req, res) => {
  try {
    await ddb.send(new ScanCommand({ TableName: DDB_TABLE, Limit: 1 }));
    res.json({ status: 'ok', region: REGION, bucket: S3_BUCKET, table: DDB_TABLE });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

app.get('/api/state', async (req, res) => {
  try {
    const events = await ensureSeeded();
    res.json({ events });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/events', async (req, res) => {
  try {
    const body = req.body || {};
    const slug = sanitizeSlug(body.slug);
    const quotaGb = Number(body.quotaGb) > 0 ? Number(body.quotaGb) : 3.5;
    const autoExpand = Boolean(body.autoExpand);
    const adminPass = String(body.adminPass || 'admin123');
    const guestPass = String(body.guestPass || 'guest123');
    const rawTags = Array.isArray(body.presetTags)
      ? body.presetTags
      : String(body.presetTags || '#MainStage,#Portraits').split(',');
    const presetTags = Array.from(new Set(rawTags.map(normalizeTag).filter(Boolean))).slice(0, 6);

    const ev = {
      slug,
      adminPass,
      guestPass,
      quotaGb,
      autoExpand,
      totalUsers: Number(body.totalUsers) || 25,
      presetTags: presetTags.length > 0 ? presetTags : ['#Collection'],
      photos: []
    };

    await saveEventToDb(ev);
    res.status(201).json({ event: ev });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/events/:slug/quota', async (req, res) => {
  try {
    const ev = await getEventBySlug(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    const deltaGb = Number(req.body?.deltaGb || 0);
    const usedGb = ev.photos.reduce((sum, p) => sum + Number(p.sizeMb || 0), 0) / 1024;
    const nextQuota = Number((Number(ev.quotaGb || 3.5) + deltaGb).toFixed(1));
    if (nextQuota < Math.max(0.5, usedGb)) {
      return res.status(400).json({ error: `Cannot shrink below ${Math.max(0.5, usedGb).toFixed(2)} GB in use` });
    }
    ev.quotaGb = nextQuota;
    await saveEventToDb(ev);
    res.json({ event: ev });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/events/:slug', async (req, res) => {
  try {
    const clean = sanitizeSlug(req.params.slug);
    const ev = await getEventBySlug(clean);
    if (ev) {
      for (const p of ev.photos) {
        if (p.s3Key) {
          await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: p.s3Key })).catch(() => {});
        }
      }
    }
    await ddb.send(new DeleteCommand({
      TableName: DDB_TABLE,
      Key: { PK: `EVENT#${clean}`, SK: 'META' }
    }));
    res.json({ deleted: clean });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/events/:slug/tags', async (req, res) => {
  try {
    const ev = await getEventBySlug(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    const tag = normalizeTag(req.body?.tag);
    if (!tag) return res.status(400).json({ error: 'Invalid tag' });
    if (ev.presetTags.length >= 6 && !ev.presetTags.includes(tag)) {
      return res.status(400).json({ error: 'Maximum 6 collection presets allowed' });
    }
    if (!ev.presetTags.includes(tag)) ev.presetTags.push(tag);
    await saveEventToDb(ev);
    res.json({ event: ev });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/events/:slug/tags', async (req, res) => {
  try {
    const ev = await getEventBySlug(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    const tag = normalizeTag(req.body?.tag);
    ev.presetTags = ev.presetTags.filter((t) => t.toLowerCase() !== tag.toLowerCase());
    await saveEventToDb(ev);
    res.json({ event: ev });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/events/:slug/upload-url', async (req, res) => {
  try {
    const clean = sanitizeSlug(req.params.slug);
    const filename = String(req.body?.filename || 'frame.jpg').replace(/[^a-zA-Z0-9._-]/g, '_');
    const contentType = String(req.body?.contentType || 'image/jpeg');
    const photoId = `up-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const s3Key = `events/${clean}/${photoId}-${filename}`;

    const uploadUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: s3Key,
        ContentType: contentType
      }),
      { expiresIn: 300 }
    );

    const downloadUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: S3_BUCKET,
        Key: s3Key
      }),
      { expiresIn: 3600 }
    );

    res.json({ photoId, s3Key, uploadUrl, downloadUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/events/:slug/photos', async (req, res) => {
  try {
    const ev = await getEventBySlug(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    const incoming = Array.isArray(req.body?.photos) ? req.body.photos : [];
    const batchMb = incoming.reduce((sum, p) => sum + Number(p.sizeMb || 0), 0);
    const usedGb = ev.photos.reduce((sum, p) => sum + Number(p.sizeMb || 0), 0) / 1024;
    const projGb = usedGb + batchMb / 1024;

    if (projGb > Number(ev.quotaGb || 3.5)) {
      if (ev.autoExpand) {
        ev.quotaGb = Number((Math.ceil(projGb) + 1.0).toFixed(1));
      } else {
        return res.status(400).json({ error: `Quota (${Number(ev.quotaGb).toFixed(1)} GB) exceeded` });
      }
    }

    for (const p of incoming) {
      ev.photos.unshift({
        id: String(p.id || `p-${Date.now()}`),
        name: String(p.name || 'frame.jpg'),
        s3Key: String(p.s3Key || ''),
        url: String(p.url || ''),
        tag: normalizeTag(p.tag) || '#Collection',
        timeSlot: String(p.timeSlot || 'Evening'),
        sizeMb: Number(p.sizeMb || 2.5),
        reports: 0,
        uploader: String(p.uploader || 'self'),
        hasMe: Boolean(p.hasMe ?? true)
      });
    }

    await saveEventToDb(ev);
    const refreshed = await getEventBySlug(ev.slug);
    res.status(201).json({ event: refreshed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/events/:slug/photos/:photoId/report', async (req, res) => {
  try {
    const ev = await getEventBySlug(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    const photo = ev.photos.find((p) => p.id === req.params.photoId);
    if (!photo) return res.status(404).json({ error: 'Photo not found' });
    photo.reports = Number(photo.reports || 0) + 1;
    await saveEventToDb(ev);
    const refreshed = await getEventBySlug(ev.slug);
    res.json({ event: refreshed, reports: photo.reports });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/events/:slug/photos/:photoId/approve', async (req, res) => {
  try {
    const ev = await getEventBySlug(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    const photo = ev.photos.find((p) => p.id === req.params.photoId);
    if (!photo) return res.status(404).json({ error: 'Photo not found' });
    photo.reports = 0;
    await saveEventToDb(ev);
    const refreshed = await getEventBySlug(ev.slug);
    res.json({ event: refreshed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/events/:slug/photos/:photoId', async (req, res) => {
  try {
    const ev = await getEventBySlug(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    const target = ev.photos.find((p) => p.id === req.params.photoId);
    if (target?.s3Key) {
      await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: target.s3Key })).catch(() => {});
    }
    ev.photos = ev.photos.filter((p) => p.id !== req.params.photoId);
    await saveEventToDb(ev);
    const refreshed = await getEventBySlug(ev.slug);
    res.json({ event: refreshed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`QR-Share backend listening on :${PORT} (${REGION}, bucket=${S3_BUCKET}, table=${DDB_TABLE})`);
});
