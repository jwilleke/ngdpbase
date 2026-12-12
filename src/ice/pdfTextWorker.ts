/**
 * The thread in the PDF reader's process that parses (#2773), so that the
 * process's main thread stays free to watch its own time, memory and parent
 * while a parse stalls: a script in one content stream cannot be interrupted
 * from inside, but the thread running it can be ended from outside.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { readPdfText } from './pdfTextParse.js';
import type { PdfTextLimits } from './pdfText.js';

const { bytes, limits } = workerData as { bytes: Uint8Array; limits: PdfTextLimits };
parentPort?.postMessage(await readPdfText(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), limits));
