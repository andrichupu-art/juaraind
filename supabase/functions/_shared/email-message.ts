export const MAX_EMAIL_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 3 * 1024 * 1024;

export type MessageStructure = {
  part: string;
  type: string;
  encoding?: string;
  parameters?: Record<string, string>;
  disposition?: string;
  dispositionParameters?: Record<string, string>;
  id?: string;
  size?: number;
  childNodes?: MessageStructure[];
};

export type MessagePartInfo = {
  body?: MessageStructure;
  attachments: MessageStructure[];
  relatedImages: MessageStructure[];
};

export function partFilename(part: MessageStructure): string | undefined {
  return part.dispositionParameters?.filename || part.parameters?.name;
}

function isAttachment(part: MessageStructure): boolean {
  return part.disposition?.toLowerCase() === 'attachment' ||
    !!partFilename(part) ||
    (!!part.id && part.type.toLowerCase().startsWith('image/'));
}

export function getMessageParts(structure: MessageStructure): MessagePartInfo {
  const attachments: MessageStructure[] = [];
  const relatedImages: MessageStructure[] = [];

  function withPartId(part: MessageStructure): MessageStructure {
    const normalized: MessageStructure = { ...part, part: part.part || '1' };
    if (part.childNodes) normalized.childNodes = part.childNodes.map(withPartId);
    return normalized;
  }

  const root = withPartId(structure);

  function isEmbeddedMessage(part: MessageStructure): boolean {
    return part.type.toLowerCase() === 'message/rfc822';
  }

  function findBody(part: MessageStructure, includeEmbeddedMessage = false): MessageStructure[] {
    if (isAttachment(part) || (isEmbeddedMessage(part) && !includeEmbeddedMessage)) return [];

    if (part.childNodes?.length) {
      const type = part.type.toLowerCase();

      if (type === 'multipart/report') {
        const originalMessage = part.childNodes.find(isEmbeddedMessage);
        const originalBody = originalMessage ? findBody(originalMessage, true) : [];
        if (originalBody.length) return originalBody;
      }

      const children = part.childNodes.filter((child) =>
        !isAttachment(child) && !isEmbeddedMessage(child)
      );

      if (type === 'multipart/related') {
        const start = part.parameters?.start?.replace(/^<|>$/g, '').toLowerCase();
        const root = start
          ? children.find((child) => child.id?.replace(/^<|>$/g, '').toLowerCase() === start)
          : undefined;
        const bodyRoot = root ?? children[0];
        return bodyRoot ? findBody(bodyRoot) : [];
      }

      return children.flatMap((child) => findBody(child));
    }

    const type = part.type.toLowerCase();
    return (type === 'text/html' || type === 'text/plain') &&
        (part.size === undefined || part.size <= MAX_EMAIL_BODY_BYTES)
      ? [part]
      : [];
  }

  function collectAttachments(part: MessageStructure) {
    if (isEmbeddedMessage(part)) return;
    if (isAttachment(part)) {
      attachments.push(part);
      if (part.id && part.type.toLowerCase().startsWith('image/')) relatedImages.push(part);
      return;
    }
    part.childNodes?.forEach(collectAttachments);
  }

  collectAttachments(root);
  const body = findBody(root).sort((a, b) => {
    const typeOrder = (candidate: MessageStructure) =>
      candidate.type.toLowerCase() === 'text/html' ? 0 : 1;
    const sizeOrder = (candidate: MessageStructure) =>
      candidate.size ?? Number.MAX_SAFE_INTEGER;
    return typeOrder(a) - typeOrder(b) || sizeOrder(a) - sizeOrder(b);
  })[0];

  return { body, attachments, relatedImages };
}

export function isWithinAttachmentLimits(
  size: number | undefined,
  capturedBytes: number,
  maxTotalBytes = MAX_ATTACHMENT_BYTES,
): boolean {
  return Number.isFinite(size) &&
    (size as number) <= MAX_ATTACHMENT_BYTES &&
    capturedBytes + (size as number) <= maxTotalBytes;
}

// --- Builder payload isi pesan (dipakai bersama email-imap & poll worker) ---
// Payload ini persis sama dengan yang dikembalikan action 'read' email-imap:
// { subject, from, from_email, to, date, html, text, message_id, attachments }.
// Karena payload di-cache di email_message_cache, satu builder dipakai semua
// pemanggil supaya isi yang dihangatkan poll worker identik dengan isi yang
// dibangun jalur langsung.

export function formatMailAddr(a?: { name?: string; address?: string }): string {
  if (!a) return '';
  return a.name ? `${a.name} <${a.address || ''}>` : (a.address || '');
}

export function formatMailAddrList(list?: Array<{ name?: string; address?: string }>): string {
  if (!list?.length) return '';
  return list.map(formatMailAddr).filter(Boolean).join(', ');
}

export function escapeMailHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function decodeMailBodyText(buffer: ArrayBuffer, charset?: string): string {
  const label = (charset || 'utf-8').trim().toLowerCase();
  try {
    return new TextDecoder(label).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

export function guessMailImageMime(filename?: string): string | null {
  const ext = (filename || '').split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'svg': return 'image/svg+xml';
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'bmp': return 'image/bmp';
    default: return null;
  }
}

export async function collectMailDownload(
  content: AsyncIterable<Uint8Array>,
  maxBytes: number,
): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of content) {
    const remaining = maxBytes - size;
    if (remaining <= 0) break;
    const limitedChunk = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    chunks.push(limitedChunk);
    size += limitedChunk.byteLength;
  }
  const buffer = new ArrayBuffer(size);
  const result = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

export function escapeRegExpLiteral(s: string): string {
  return s.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
}

// Minimal antarmuka klien IMAP yang dibutuhkan builder (ImapFlow memenuhi ini).
export type MailDownloadClient = {
  download: (
    seq: string,
    part: string,
    opts: { uid: true; maxBytes?: number },
  ) => Promise<{ content?: AsyncIterable<Uint8Array> } | undefined>;
};

export type MailEnvelope = {
  subject?: string;
  from?: Array<{ name?: string; address?: string }>;
  to?: Array<{ name?: string; address?: string }>;
  date?: string | Date | null;
  messageId?: string;
};

export async function buildMessageReadPayload(
  client: MailDownloadClient,
  uid: number,
  fetched: { envelope?: MailEnvelope; bodyStructure?: MessageStructure },
): Promise<Record<string, unknown>> {
  const structure = fetched.bodyStructure as MessageStructure;
  const parts = getMessageParts(structure);
  let bodyContent = '';
  let html = '';
  if (parts.body) {
    const downloadedBody = await client.download(String(uid), parts.body.part, {
      uid: true,
      maxBytes: MAX_EMAIL_BODY_BYTES,
    });
    if (downloadedBody?.content && typeof downloadedBody.content[Symbol.asyncIterator] === 'function') {
      const bodyBuffer = await collectMailDownload(downloadedBody.content, MAX_EMAIL_BODY_BYTES);
      bodyContent = decodeMailBodyText(bodyBuffer, parts.body.parameters?.charset);
      if (parts.body.type.toLowerCase() === 'text/html') html = bodyContent;
    }
  }
  if (!html && bodyContent) {
    html = `<pre style="white-space:pre-wrap;font-family:inherit">${escapeMailHtml(bodyContent)}</pre>`;
  }
  if (!parts.body && !bodyContent) {
    bodyContent = parts.attachments.length
      ? '(Email ini tidak memiliki bagian teks yang dapat ditampilkan.)'
      : '(tidak ada isi)';
  }

  let capturedAttachmentBytes = 0;
  for (const attachment of parts.relatedImages) {
    const cid = attachment.id?.replace(/^<|>$/g, '');
    if (!cid || !new RegExp(`cid:${escapeRegExpLiteral(cid)}`, 'i').test(html)) continue;
    if (!isWithinAttachmentLimits(
      attachment.size,
      capturedAttachmentBytes,
      MAX_TOTAL_ATTACHMENT_BYTES,
    )) continue;
    const downloaded = await client.download(String(uid), attachment.part, {
      uid: true,
      maxBytes: Math.min(MAX_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES - capturedAttachmentBytes),
    });
    const content = downloaded?.content &&
        typeof downloaded.content[Symbol.asyncIterator] === 'function'
      ? await collectMailDownload(
        downloaded.content,
        Math.min(MAX_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES - capturedAttachmentBytes),
      )
      : undefined;
    if (content) capturedAttachmentBytes += content.byteLength;
    if (cid && content) {
      const mime = attachment.type.toLowerCase() || guessMailImageMime(partFilename(attachment)) ||
        'application/octet-stream';
      html = html.replace(
        new RegExp(`cid:${escapeRegExpLiteral(cid)}`, 'gi'),
        `data:${mime};base64,${bytesToBase64(new Uint8Array(content))}`,
      );
    }
  }

  const attachmentsOut = parts.attachments.map((part) => ({
    part: part.part,
    filename: partFilename(part) || 'lampiran',
    content_type: part.type || 'application/octet-stream',
    size: part.size || 0,
    downloadable: isWithinAttachmentLimits(part.size, 0),
  }));

  const envelope = fetched.envelope || {};
  return {
    subject: envelope.subject || '',
    from: formatMailAddr(envelope.from?.[0]),
    from_email: envelope.from?.[0]?.address || '',
    to: formatMailAddrList(envelope.to),
    date: envelope.date ? new Date(envelope.date as string).toISOString() : null,
    html: html || null,
    text: bodyContent,
    message_id: envelope.messageId || '',
    attachments: attachmentsOut,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
