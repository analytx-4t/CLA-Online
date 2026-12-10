/**
 * bookPdf.js
 *
 * Access to the CLA book PDFs. They live on this server, in the project's `books/` folder
 * (or the folder named by BOOKS_DIR), and are sent by /api/book-file with range support so a
 * browser can open a cited page without downloading the whole book. S3 is kept only as a
 * fallback for a book that is not on disk and only when AWS credentials are configured.
 *
 * A link is handed out only after the file is confirmed readable, so a reader is never sent
 * to an error page; when the PDF cannot be reached the caller falls back to the book-page
 * text view.
 */

const fs = require('fs');
const path = require('path');

const S3_BOOK_FILES = [
  "Basic Concepts of Company & It's Structure_PRINT.pdf",
  'Basic_Concepts_of_Company_and_Its_Structure_PRINT.pdf',
  'Company Finance, Investment & Audit_PRINT.pdf',
  'Company_Finance_Investment_and_Audit_PRINT.pdf',
  'Corporate Compliance & Law_PRINT.pdf',
  'Corporate Dispute & Remedies_PRINT.pdf',
  'Corporate_Compliance_and_Law_PRINT.pdf',
  'Corporate_Dispute_and_Remedies_PRINT.pdf',
  'Key Managerial Personnel_PRINT.pdf',
  'Key_Managerial_Personnel_PRINT.pdf',
  'Legal Doctrines & Principles_PRINT.pdf',
  'Legal_Doctrines_and_Principles_PRINT.pdf',
  'Meetings & Governance_PRINT.pdf',
  'Meetings_and_Governance_PRINT.pdf',
  'Share Capital & Securities Law_PRINT (1).pdf',
  'Share_Capital_and_Securities_Law_PRINT.pdf',
  'Share_Capital_and_Securities_Law_PRINT_1.pdf',
];

const AVAILABLE_TTL_MS = 10 * 60 * 1000;
const UNAVAILABLE_TTL_MS = 60 * 1000;
const availabilityCache = new Map();
let s3Client = null;

const squash = (value) => String(value || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
// Book names are stored both as "Share Capital & Securities Law_PRINT (1).pdf" and as
// "Share_Capital_and_Securities_Law_PRINT.pdf"; ignore the copy suffix when matching.
const bookStem = (value) => squash(value).replace(/pdf$/, '').replace(/print1$/, 'print');

const booksDir = () => path.resolve(process.env.BOOKS_DIR || path.join(__dirname, '..', 'books'));

function cleanFileName(rawFileName) {
  let fileName = path.basename(String(rawFileName || '').trim().replace(/\\/g, '/'));
  if (!fileName || ['unknown', 'null', 'undefined'].includes(fileName.toLowerCase())) return null;
  if (!/\.pdf$/i.test(fileName)) fileName += '.pdf';
  return fileName;
}

function matchName(fileName, candidates) {
  const wanted = bookStem(fileName);
  return candidates.find((b) => bookStem(b) === wanted) ||
    candidates.find((b) => wanted.length > 8 && (bookStem(b).includes(wanted) || wanted.includes(bookStem(b)))) ||
    null;
}

function localBooks() {
  try {
    return fs.readdirSync(booksDir()).filter((f) => /\.pdf$/i.test(f));
  } catch {
    return [];
  }
}

/** Absolute path of the book on this server, or null when it is not there. */
function resolveLocalBook(rawFileName) {
  const fileName = cleanFileName(rawFileName);
  if (!fileName) return null;
  const match = matchName(fileName, localBooks());
  if (!match) return null;
  const full = path.join(booksDir(), match);
  // The name comes from a request: never let it leave the books folder.
  if (path.dirname(full) !== booksDir()) return null;
  return full;
}

function resolveBookKey(rawFileName) {
  const fileName = cleanFileName(rawFileName);
  if (!fileName) return null;
  const match = matchName(fileName, S3_BOOK_FILES) || fileName;
  return `books/${match.replace(/^books\//, '')}`;
}

function getClient() {
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) return null;
  if (!s3Client) {
    const { S3Client } = require('@aws-sdk/client-s3');
    s3Client = new S3Client({
      region: process.env.AWS_REGION || 'us-east-1',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
  }
  return s3Client;
}

const bucketName = () => process.env.AWS_BUCKET_NAME || 'cla-online-books';

/**
 * Resolves to { available: true, local, path?, key? } when the PDF is readable,
 * otherwise { available: false, reason }.
 */
async function checkBookPdf(fileName) {
  if (!cleanFileName(fileName)) return { available: false, reason: 'No book file name was given.' };

  const localPath = resolveLocalBook(fileName);
  if (localPath) return { available: true, local: true, path: localPath, name: path.basename(localPath) };

  const key = resolveBookKey(fileName);
  const cached = availabilityCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;

  let result;
  const client = getClient();
  if (!client) {
    result = { available: false, reason: `"${fileName}" is not in ${booksDir()} and no S3 credentials are configured.` };
  } else {
    try {
      const { HeadObjectCommand } = require('@aws-sdk/client-s3');
      await client.send(new HeadObjectCommand({ Bucket: bucketName(), Key: key }));
      result = { available: true, local: false, key };
    } catch (error) {
      const code = error?.name || error?.Code || 'Error';
      const status = error?.$metadata?.httpStatusCode;
      result = { available: false, reason: `${code}${status ? ` (HTTP ${status})` : ''}: ${error?.message || 'S3 request failed'}` };
    }
  }
  if (!result.available) console.error(`[Book PDF] ${fileName} is not available: ${result.reason}`);
  availabilityCache.set(key, { result, expires: Date.now() + (result.available ? AVAILABLE_TTL_MS : UNAVAILABLE_TTL_MS) });
  return result;
}

/** URL a browser can open for a book that checkBookPdf found. */
async function bookPdfUrl(pdf, expiresInSeconds = 7200) {
  if (pdf.local) return `/api/book-file/${encodeURIComponent(pdf.name)}`;
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  return getSignedUrl(getClient(), new GetObjectCommand({
    Bucket: bucketName(),
    Key: pdf.key,
    ResponseContentType: 'application/pdf',
    ResponseContentDisposition: 'inline',
  }), { expiresIn: expiresInSeconds });
}

/** Sends a local book PDF, honouring single Range requests. Returns false when not found. */
function sendLocalBook(req, res, rawName) {
  const full = resolveLocalBook(rawName);
  if (!full) return false;
  const stats = fs.statSync(full);
  const size = stats.size;
  const headers = {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(path.basename(full))}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=86400',
    'Last-Modified': stats.mtime.toUTCString(),
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? parseInt(range[1], 10) : size - parseInt(range[2], 10);
    let end = range[1] && range[2] ? parseInt(range[2], 10) : size - 1;
    start = Math.max(0, start);
    end = Math.min(end, size - 1);
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return true;
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(full, { start, end }).pipe(res);
    return true;
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  if (req.method === 'HEAD') { res.end(); return true; }
  fs.createReadStream(full).pipe(res);
  return true;
}

module.exports = { resolveBookKey, resolveLocalBook, checkBookPdf, bookPdfUrl, sendLocalBook, booksDir };
