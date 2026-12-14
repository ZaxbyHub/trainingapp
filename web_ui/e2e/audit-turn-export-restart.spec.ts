/**
 * #439 AC2 real-model acceptance. This dedicated Chromium gate is opt-in:
 * ordinary weights-less CI does not silently skip or claim this scenario.
 * No model/network mocks or token substitution are used.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';

test.skip(({ browserName }) => browserName !== 'chromium', 'the bundled Fast model restart acceptance is Chromium-only');
test.describe.configure({ timeout: 12 * 60_000 });

const MODEL_PUBLIC_PATH = 'public/models/llm/lfm2-1.2b-rag/model.gguf';
const MODEL_DIST_PATH = 'dist/models/llm/lfm2-1.2b-rag/model.gguf';
const MODEL_BYTES = 730_894_048;
const RESPONSE_TIMEOUT_MS = 180_000;
const MAX_BUILD_RESPONSE_BYTES = 8 * 1024 * 1024;
const RUN_ID = `audit-439-${Date.now().toString(36)}`;
const FIXTURE_NAME = 'audit-439-evidence.txt';
const FIXTURE_TEXT = 'Audit fixture: the archive badge is COBALT-47 and its storage room is C-17.';

async function sha256File(path: string): Promise<string> {
  return await new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
    stream.on('data', (chunk: Buffer) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function exportBody(markdown: string): string {
  // The Markdown header's locale timestamp changes on each export. Message
  // content, ordering and status must otherwise be identical across reload.
  return markdown.replace(/^_Exported .*_\r?\n/m, '');
}

function exportedMessages(markdown: string): Array<{ role: 'user' | 'assistant'; content: string }> {
  const body = exportBody(markdown);
  const chunks = body.split(/^## (You|Assistant)\r?\n/m).slice(1);
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (let i = 0; i + 1 < chunks.length; i += 2) {
    const role = chunks[i] === 'You' ? 'user' : 'assistant';
    let content = (chunks[i + 1] ?? '').replace(/^\r?\n/, '');
    const nextSection = content.search(/^\*\*Sources:\*\*\r?$/m);
    if (nextSection >= 0) content = content.slice(0, nextSection);
    const statusStart = role === 'assistant'
      ? content.search(/(?:\r?\n){2}_\(Response (?:stopped|was interrupted)\)_(?:\r?\n){1,2}$/)
      : -1;
    if (statusStart >= 0) content = content.slice(0, statusStart);
    else if (nextSection >= 0 || i + 2 < chunks.length) content = content.replace(/(?:\r?\n){2}$/, '');
    else content = content.replace(/\r?\n$/, '');
    messages.push({ role, content });
  }
  return messages;
}

interface AuditBuildBinding {
  headSha: string;
  indexSha256: string;
  entryPath: string;
  entrySha256: string;
}

async function hashBoundedBuildResponse(page: Page, url: string): Promise<string> {
  const response = await page.request.get(url, { timeout: 20_000 });
  expect(response.ok(), `build artifact request failed: ${url} (${response.status()})`).toBe(true);
  const contentLength = Number(response.headers()['content-length']);
  expect(Number.isFinite(contentLength) && contentLength <= MAX_BUILD_RESPONSE_BYTES,
    `build artifact must advertise a size no larger than ${MAX_BUILD_RESPONSE_BYTES} bytes`).toBe(true);
  const body = await response.body();
  expect(body.byteLength).toBeLessThanOrEqual(MAX_BUILD_RESPONSE_BYTES);
  return createHash('sha256').update(body).digest('hex');
}

async function hashRequiredRetrievalAssets(webRoot: string): Promise<{ manifestPath: string; manifestSha256: string; files: Array<{ path: string; sha256: string }> }> {
  const manifestCandidates = [
    resolve(webRoot, 'dist/models/manifest.json'),
    resolve(webRoot, 'public/models/manifest.json'),
  ];
  const manifestPath = manifestCandidates.find(existsSync);
  if (!manifestPath) throw new Error('Bundled model manifest must be present in the staged build');
  expect(statSync(manifestPath).size).toBeLessThanOrEqual(1024 * 1024);
  const manifestBytes = await readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as {
    models: Array<{ id: string; files: Array<{ path: string; required?: boolean }> }>;
  };
  const retrievalIds = ['snowflake-arctic-embed-m-v1.5', 'ettin-reranker-32m-v1'];
  const files: Array<{ path: string; sha256: string }> = [];
  for (const id of retrievalIds) {
    const model = manifest.models.find((candidate) => candidate.id === id);
    expect(model, `model manifest must include retrieval asset group ${id}`).toBeTruthy();
    const onnxFiles = model!.files.filter((file) => file.required !== false && file.path.endsWith('.onnx'));
    expect(onnxFiles.length, `${id} must declare a required ONNX retrieval asset`).toBeGreaterThan(0);
    for (const file of onnxFiles) {
      const candidates = [
        resolve(webRoot, 'dist/models', file.path),
        resolve(webRoot, 'public/models', file.path),
      ];
      const path = candidates.find(existsSync);
      expect(path, `staged required retrieval asset is missing: ${file.path}`).toBeTruthy();
      files.push({ path: file.path, sha256: await sha256File(path!) });
    }
  }
  return {
    manifestPath,
    manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    files,
  };
}

async function waitForReady(page: Page): Promise<void> {
  await expect(page.getByText('Initializing search services', { exact: false })).toHaveCount(0, {
    timeout: 60_000,
  });
}

async function send(page: Page, prompt: string): Promise<void> {
  await page.getByRole('textbox', { name: 'Message input' }).fill(prompt);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('button', { name: 'Stop generation' })).toBeVisible({ timeout: 30_000 });
}

async function waitForCompleteAssistant(page: Page, index: number): Promise<Locator> {
  const body = page.locator('.chat-msg--assistant .chat-msg__body').nth(index);
  await expect(body).toBeVisible({ timeout: RESPONSE_TIMEOUT_MS });
  await expect.poll(async () => normalizeText(await body.innerText()), {
    timeout: RESPONSE_TIMEOUT_MS,
    message: 'the bundled Fast model must produce visible output',
  }).not.toBe('');
  await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0, { timeout: RESPONSE_TIMEOUT_MS });
  return body;
}

async function stopAfterFirstOutput(page: Page, index: number): Promise<string> {
  const body = page.locator('.chat-msg--assistant .chat-msg__body').nth(index);
  await expect(body).toBeVisible({ timeout: RESPONSE_TIMEOUT_MS });
  await expect.poll(async () => normalizeText(await body.innerText()), {
    timeout: RESPONSE_TIMEOUT_MS,
    message: 'the real Fast model must stream visible output before Stop is exercised',
  }).not.toBe('');
  const firstOutput = normalizeText(await body.innerText());
  await page.getByRole('button', { name: 'Stop generation' }).click();
  await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('[data-role="assistant"]').nth(index)).toContainText('Response stopped');
  const stoppedOutput = normalizeText(await body.innerText());
  expect(stoppedOutput.startsWith(firstOutput)).toBe(true);
  return stoppedOutput;
}

async function exportMarkdown(page: Page, path: string): Promise<{ text: string; sha256: string }> {
  const pending = page.waitForEvent('download', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Export conversation as Markdown' }).click();
  const download = await pending;
  await download.saveAs(path);
  const bytes = await readFile(path);
  return { text: bytes.toString('utf8'), sha256: createHash('sha256').update(bytes).digest('hex') };
}

test('real Fast turn survives export/reload, Stop, regeneration and panel reset', async ({ page }, testInfo) => {
  expect(process.env.TRAININGAPP_REAL_MODEL_E2E).toBe('1');
  const expectedHead = process.env.TRAININGAPP_AUDIT_HEAD_SHA;
  const expectedModelHash = process.env.TRAININGAPP_FAST_MODEL_SHA256?.toLowerCase();
  expect(expectedHead, 'pass the exact audited checkout SHA').toMatch(/^[0-9a-f]{40}$/i);
  expect(expectedModelHash, 'pass the expected staged Fast GGUF SHA-256').toMatch(/^[0-9a-f]{64}$/);

  const webRoot = resolve(testInfo.config.rootDir, '..');
  const repoRoot = resolve(webRoot, '..');
  const actualHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  expect(actualHead.toLowerCase()).toBe(expectedHead!.toLowerCase());
  const bindingText = process.env.TRAININGAPP_AUDIT_BUILD_BINDING;
  expect(bindingText, 'runner must provide the bounded staged build binding').toBeTruthy();
  const buildBinding = JSON.parse(bindingText!) as AuditBuildBinding;
  expect(buildBinding.headSha.toLowerCase()).toBe(actualHead.toLowerCase());
  expect(buildBinding.indexSha256).toMatch(/^[0-9a-f]{64}$/i);
  expect(buildBinding.entrySha256).toMatch(/^[0-9a-f]{64}$/i);
  expect(buildBinding.entryPath).toMatch(/^\/?assets\//);
  const modelCandidates = [
    resolve(webRoot, MODEL_DIST_PATH),
    resolve(webRoot, MODEL_PUBLIC_PATH),
  ];
  const modelPath = modelCandidates.find(existsSync);
  expect(modelPath, `staged Fast model must exist at one of: ${modelCandidates.join(', ')}`).toBeTruthy();
  expect(statSync(modelPath!).size).toBe(MODEL_BYTES);
  const actualModelHash = await sha256File(modelPath!);
  expect(actualModelHash).toBe(expectedModelHash);
  const retrievalAssets = await hashRequiredRetrievalAssets(webRoot);

  const ownedDir = testInfo.outputPath('audit-439');
  await mkdir(ownedDir, { recursive: true });
  const receiptPath = resolve(ownedDir, 'receipt.json');
  const receipt: {
    [key: string]: unknown;
    status: string;
    evidence: string[];
    build: AuditBuildBinding & { rootResponseSha256: string; entryResponseSha256: string };
  } = {
    schema: 'trainingapp-audit-439-browser-run-v1',
    runId: RUN_ID,
    status: 'running',
    headSha: actualHead,
    interruptionCase: 'Explicit Stop immediately after first visible Fast output. Abrupt navigation interruption is covered by the deterministic transition unit case to avoid adding another full-model run.',
    model: { id: 'lfm2-1.2b-rag', path: modelPath!, bytes: MODEL_BYTES, sha256: actualModelHash },
    retrieval: retrievalAssets,
    build: { ...buildBinding, rootResponseSha256: '', entryResponseSha256: '' },
    browser: 'chromium',
    storage: { owner: 'isolated Playwright browser context', persistentProfile: false, outputDirectory: ownedDir },
    evidence: [] as string[],
  };
  // The isolated Playwright context owns its IndexedDB. Only small, explicit
  // receipts and Markdown downloads are written to its bounded output path.
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  let servedModelStatus: number | undefined;
  const servedRetrievalResponses: Array<{ path: string; status: number }> = [];
  page.on('response', (response) => {
    if (response.url().includes('/models/llm/lfm2-1.2b-rag/model.gguf')) {
      servedModelStatus = response.status();
    }
    const responsePath = new URL(response.url()).pathname;
    if (responsePath.includes('/models/') && responsePath.endsWith('.onnx')) {
      servedRetrievalResponses.push({ path: responsePath, status: response.status() });
    }
  });

  try {
    await page.goto('/');
    await waitForReady(page);
    const rootUrl = new URL('/', page.url()).toString();
    const entryUrl = new URL(buildBinding.entryPath, page.url());
    const modelManifestUrl = new URL('/models/manifest.json', page.url()).toString();
    expect(entryUrl.origin).toBe(new URL(page.url()).origin);
    receipt.build.rootResponseSha256 = await hashBoundedBuildResponse(page, rootUrl);
    receipt.build.entryResponseSha256 = await hashBoundedBuildResponse(page, entryUrl.toString());
    const servedManifestSha256 = await hashBoundedBuildResponse(page, modelManifestUrl);
    expect(receipt.build.rootResponseSha256).toBe(buildBinding.indexSha256);
    expect(receipt.build.entryResponseSha256).toBe(buildBinding.entrySha256);
    expect(servedManifestSha256).toBe(retrievalAssets.manifestSha256);
    receipt.retrieval = { ...retrievalAssets, servedManifestUrl: modelManifestUrl, servedManifestSha256 };

    // Add one small, deterministic document through the public upload UI so
    // the first response must use real local retrieval and the bundled model.
    await page.getByRole('button', { name: 'Documents', exact: true }).click();
    await page.getByTestId('document-dropzone').locator('input[type="file"]').setInputFiles({
      name: FIXTURE_NAME,
      mimeType: 'text/plain',
      buffer: Buffer.from(FIXTURE_TEXT, 'utf8'),
    });
    await expect(page.getByText(FIXTURE_NAME, { exact: false })).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await waitForReady(page);

    const completedPrompt = 'Using the uploaded audit note, answer the archive badge and room question. Cite the note.';
    await send(page, completedPrompt);
    const completedBody = await waitForCompleteAssistant(page, 0);
    const completedDomText = await completedBody.innerText();
    expect(normalizeText(completedDomText)).not.toMatch(/insufficient evidence|could not find/i);
    const completedRow = page.locator('[data-role="assistant"]').nth(0);
    await expect(completedRow).toContainText('From your documents');
    await expect(completedRow).toContainText(FIXTURE_NAME);
    expect(servedModelStatus, 'the response must load the exact bundled Fast GGUF from this app').toBeDefined();
    expect([200, 206]).toContain(servedModelStatus);
    expect(servedRetrievalResponses.some((response) => response.status === 200 || response.status === 206),
      'the document query must request a real staged ONNX retrieval asset').toBe(true);
    receipt.servedAssets = { fastModelStatus: servedModelStatus, retrieval: servedRetrievalResponses };
    receipt.evidence.push('grounded-completed-turn-and-served-fast-gguf');

    const interruptedPrompt = `Explain the uploaded audit note in a long answer for a Stop test. Marker ${RUN_ID}.`;
    await send(page, interruptedPrompt);
    const stoppedText = await stopAfterFirstOutput(page, 1);
    const stoppedRow = page.locator('[data-role="assistant"]').nth(1);
    await expect(stoppedRow).toContainText(stoppedText);
    receipt.evidence.push('stop-after-first-real-model-output');

    const beforePath = resolve(ownedDir, 'before-reload.md');
    const before = await exportMarkdown(page, beforePath);
    expect(before.text).toContain('_(Response stopped)_');
    const beforeMessages = exportedMessages(before.text);
    expect(beforeMessages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(beforeMessages[0]?.content).toBe(completedPrompt);
    expect(beforeMessages[1]?.content).toBeTruthy();
    expect(beforeMessages[2]?.content).toBe(interruptedPrompt);
    expect(beforeMessages[3]?.content).toBeTruthy();
    const firstUserId = await page.locator('[data-role="user"]').nth(0).getAttribute('data-message-id');
    const stoppedUserId = await page.locator('[data-role="user"]').nth(1).getAttribute('data-message-id');
    const completedAssistantId = await page.locator('[data-role="assistant"]').nth(0).getAttribute('data-message-id');
    const stoppedAssistantId = await page.locator('[data-role="assistant"]').nth(1).getAttribute('data-message-id');
    expect([firstUserId, stoppedUserId, completedAssistantId, stoppedAssistantId]).toEqual([
      expect.any(String), expect.any(String), expect.any(String), expect.any(String),
    ]);
    expect(new Set([firstUserId, stoppedUserId, completedAssistantId, stoppedAssistantId]).size).toBe(4);
    const beforeDom = {
      user: [
        await page.locator('[data-role="user"]').nth(0).innerText(),
        await page.locator('[data-role="user"]').nth(1).innerText(),
      ],
      assistant: [completedDomText, await stoppedRow.locator('.chat-msg__body').innerText()],
    };
    const beforeDomDigests = [...beforeDom.user, ...beforeDom.assistant].map(sha256Text);
    receipt.beforeReload = {
      exportSha256: before.sha256,
      exportBodySha256: sha256Text(exportBody(before.text)),
      rawMessageSha256: beforeMessages.map((message) => sha256Text(message.content)),
      domTextSha256: beforeDomDigests,
      messageIds: [firstUserId, completedAssistantId, stoppedUserId, stoppedAssistantId],
    };
    receipt.evidence.push('raw-markdown-contains-partial-turn-and-stopped-status');

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 });
    await waitForReady(page);
    await expect(page.locator('[data-role="user"]')).toHaveCount(2, { timeout: 45_000 });
    const restoredCompleted = page.locator('.chat-msg--assistant .chat-msg__body').nth(0);
    const restoredStopped = page.locator('.chat-msg--assistant .chat-msg__body').nth(1);
    await expect(restoredCompleted).toBeVisible();
    await expect(restoredStopped).toBeVisible();
    await expect(page.locator('[data-role="user"]').nth(0)).toHaveAttribute('data-message-id', firstUserId!);
    await expect(page.locator('[data-role="user"]').nth(1)).toHaveAttribute('data-message-id', stoppedUserId!);
    await expect(page.locator('[data-role="assistant"]').nth(0)).toHaveAttribute('data-message-id', completedAssistantId!);
    await expect(page.locator('[data-role="assistant"]').nth(1)).toHaveAttribute('data-message-id', stoppedAssistantId!);
    expect(await restoredCompleted.innerText()).toBe(completedDomText);
    expect(normalizeText(await restoredStopped.innerText())).toBe(stoppedText);
    await expect(page.locator('[data-role="assistant"]').nth(1)).toContainText('Response stopped');
    const afterPath = resolve(ownedDir, 'after-reload.md');
    const after = await exportMarkdown(page, afterPath);
    const afterMessages = exportedMessages(after.text);
    expect(afterMessages.map((message) => message.content)).toEqual(beforeMessages.map((message) => message.content));
    expect(exportBody(after.text)).toBe(exportBody(before.text));
    receipt.afterReload = {
      exportSha256: after.sha256,
      exportBodySha256: sha256Text(exportBody(after.text)),
      rawMessageSha256: afterMessages.map((message) => sha256Text(message.content)),
      domTextSha256: [
        await page.locator('[data-role="user"]').nth(0).innerText(),
        await page.locator('[data-role="user"]').nth(1).innerText(),
        await restoredCompleted.innerText(),
        await restoredStopped.innerText(),
      ].map(sha256Text),
      messageIds: [firstUserId, completedAssistantId, stoppedUserId, stoppedAssistantId],
    };
    expect((receipt.afterReload as { domTextSha256: string[] }).domTextSha256).toEqual(beforeDomDigests);
    receipt.evidence.push('dom-and-export-retained-identical-turns-after-reload');

    // Use the product's actual retry control on the stopped turn; the retry
    // must remain in that assistant turn and complete without corrupting turn 0.
    await page.locator('[data-role="assistant"]').nth(1).getByRole('button', { name: 'Regenerate response' }).click();
    await expect(page.getByRole('button', { name: 'Stop generation' })).toBeVisible({ timeout: 30_000 });
    const retriedBody = await waitForCompleteAssistant(page, 1);
    const retriedDomText = await retriedBody.innerText();
    expect(normalizeText(retriedDomText)).not.toBe('');
    const regeneratedAssistantId = await page.locator('[data-role="assistant"]').nth(1).getAttribute('data-message-id');
    expect(regeneratedAssistantId).toEqual(expect.any(String));
    expect(regeneratedAssistantId).not.toBe(stoppedAssistantId);
    await expect(page.locator('[data-role="user"]').nth(1)).toHaveAttribute('data-message-id', stoppedUserId!);
    expect(normalizeText(await restoredCompleted.innerText())).toBe(normalizeText(completedDomText));
    await expect(page.locator('[data-role="assistant"]')).toHaveCount(2);
    const regeneratedPath = resolve(ownedDir, 'after-regenerate.md');
    const regenerated = await exportMarkdown(page, regeneratedPath);
    const regeneratedMessages = exportedMessages(regenerated.text);
    expect(regeneratedMessages).toHaveLength(4);
    expect(regeneratedMessages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(regeneratedMessages[0]?.content).toBe(completedPrompt);
    expect(regeneratedMessages[1]?.content).toBe(beforeMessages[1]?.content);
    expect(regeneratedMessages[2]?.content).toBe(interruptedPrompt);
    expect(regeneratedMessages[3]?.content).toBeTruthy();
    expect(regeneratedMessages[3]?.content).toBeTruthy();
    expect(regenerated.text).not.toContain('_(Response stopped)_');
    expect(regenerated.text).not.toContain('_(Response was interrupted)_');
    receipt.afterRegenerate = {
      exportSha256: regenerated.sha256,
      exportBodySha256: sha256Text(exportBody(regenerated.text)),
      rawMessageSha256: regeneratedMessages.map((message) => sha256Text(message.content)),
      rawRegeneratedAssistantSha256: sha256Text(regeneratedMessages[3]!.content),
      domRegeneratedAssistantSha256: sha256Text(retriedDomText),
      userMessageId: stoppedUserId,
      assistantMessageId: regeneratedAssistantId,
    };
    receipt.evidence.push('actual-regenerate-control-kept-following-turn-separate');

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 });
    await waitForReady(page);
    await expect(page.locator('[data-role="user"]')).toHaveCount(2, { timeout: 45_000 });
    await expect(page.locator('[data-role="assistant"]')).toHaveCount(2, { timeout: 45_000 });
    await expect(page.locator('[data-role="user"]').nth(1)).toHaveAttribute('data-message-id', stoppedUserId!);
    await expect(page.locator('[data-role="assistant"]').nth(1)).toHaveAttribute('data-message-id', regeneratedAssistantId!);
    const reloadedRegeneratedBody = page.locator('.chat-msg--assistant .chat-msg__body').nth(1);
    expect(await reloadedRegeneratedBody.innerText()).toBe(retriedDomText);
    const regeneratedReloadPath = resolve(ownedDir, 'after-regenerate-reload.md');
    const regeneratedReload = await exportMarkdown(page, regeneratedReloadPath);
    expect(exportBody(regeneratedReload.text)).toBe(exportBody(regenerated.text));
    expect(exportedMessages(regeneratedReload.text).map((message) => message.content)).toEqual(
      regeneratedMessages.map((message) => message.content),
    );
    receipt.afterRegenerateReload = {
      exportSha256: regeneratedReload.sha256,
      exportBodySha256: sha256Text(exportBody(regeneratedReload.text)),
      rawMessageSha256: exportedMessages(regeneratedReload.text).map((message) => sha256Text(message.content)),
      userMessageId: stoppedUserId,
      assistantMessageId: regeneratedAssistantId,
    };
    receipt.evidence.push('regenerated-text-and-new-assistant-id-survive-reload');

    const priorConversationTitle = await page.locator('.app-sidebar__conversations .app-conv__title').first().getAttribute('title');
    expect(priorConversationTitle).toBeTruthy();
    const priorConversation = page.locator('.app-sidebar__conversations button.app-conv__select').filter({
      has: page.getByTitle(priorConversationTitle!, { exact: true }),
    });

    await page.getByRole('button', { name: 'Clear Chat' }).click();
    await page.getByRole('button', { name: 'Confirm Clear?' }).click();
    await expect(page.locator('[data-role="user"]')).toHaveCount(0, { timeout: 30_000 });
    await expect(page.locator('[data-role="assistant"]')).toHaveCount(0, { timeout: 30_000 });
    await expect(priorConversation).toHaveCount(1);
    receipt.evidence.push('new-chat-reset-kept-prior-conversation-history');

    // A unique next conversation proves reset switched ownership rather than
    // erasing the prior history. It remains a real Fast generation.
    const newChatPrompt = `Fresh ${RUN_ID}-new conversation. Reply with one short sentence.`;
    await send(page, newChatPrompt);
    const newChatBody = await waitForCompleteAssistant(page, 0);
    const newChatDomText = await newChatBody.innerText();
    expect(normalizeText(newChatDomText)).not.toBe('');
    const newUserId = await page.locator('[data-role="user"]').first().getAttribute('data-message-id');
    const newAssistantId = await page.locator('[data-role="assistant"]').first().getAttribute('data-message-id');
    expect(newUserId).not.toBe(firstUserId);
    expect(newUserId).not.toBe(stoppedUserId);
    expect(newAssistantId).not.toBe(completedAssistantId);
    expect(newAssistantId).not.toBe(regeneratedAssistantId);
    const newChatPath = resolve(ownedDir, 'new-chat.md');
    const newChat = await exportMarkdown(page, newChatPath);
    expect(exportedMessages(newChat.text).map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(exportedMessages(newChat.text)[0]?.content).toBe(newChatPrompt);
    expect(exportedMessages(newChat.text)[1]?.content).toBeTruthy();
    receipt.newChat = {
      exportSha256: newChat.sha256,
      exportBodySha256: sha256Text(exportBody(newChat.text)),
      rawMessageSha256: exportedMessages(newChat.text).map((message) => sha256Text(message.content)),
      domMessageSha256: [await page.locator('[data-role="user"]').first().innerText(), newChatDomText].map(sha256Text),
      messageIds: [newUserId, newAssistantId],
    };

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 });
    await waitForReady(page);
    await expect(page.locator('[data-role="user"]')).toHaveCount(1, { timeout: 45_000 });
    await expect(page.locator('[data-role="assistant"]')).toHaveCount(1, { timeout: 45_000 });
    await expect(page.locator('[data-role="user"]').first()).toHaveAttribute('data-message-id', newUserId!);
    await expect(page.locator('[data-role="assistant"]').first()).toHaveAttribute('data-message-id', newAssistantId!);
    expect(await page.locator('.chat-msg--assistant .chat-msg__body').first().innerText()).toBe(newChatDomText);
    await expect(priorConversation).toHaveCount(1);
    const newChatReloadPath = resolve(ownedDir, 'new-chat-reload.md');
    const newChatReload = await exportMarkdown(page, newChatReloadPath);
    expect(exportBody(newChatReload.text)).toBe(exportBody(newChat.text));
    expect(newChatReload.text).toContain(newChatPrompt);
    receipt.newChatReload = {
      exportSha256: newChatReload.sha256,
      exportBodySha256: sha256Text(exportBody(newChatReload.text)),
      rawMessageSha256: exportedMessages(newChatReload.text).map((message) => sha256Text(message.content)),
      messageIds: [newUserId, newAssistantId],
    };

    // Reopen the preserved older conversation from the actual sidebar list.
    await priorConversation.click();
    await expect(page.locator('[data-role="user"]')).toHaveCount(2, { timeout: 45_000 });
    await expect(page.locator('[data-role="assistant"]')).toHaveCount(2, { timeout: 45_000 });
    await expect(page.locator('[data-role="user"]').nth(0)).toHaveAttribute('data-message-id', firstUserId!);
    await expect(page.locator('[data-role="user"]').nth(1)).toHaveAttribute('data-message-id', stoppedUserId!);
    await expect(page.locator('[data-role="assistant"]').nth(0)).toHaveAttribute('data-message-id', completedAssistantId!);
    await expect(page.locator('[data-role="assistant"]').nth(1)).toHaveAttribute('data-message-id', regeneratedAssistantId!);
    receipt.evidence.push('new-conversation-reloads-alone-and-prior-history-reopens-intact');

    receipt.interruptionEvidence = 'The browser acceptance stops immediately after first visible model output; deterministic interrupted-state transition coverage remains in the separate unit suite.';
    receipt.status = 'passed';
  } catch (error) {
    receipt.status = 'failed';
    throw error;
  } finally {
    await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    await testInfo.attach('audit-439-receipt', { path: receiptPath, contentType: 'application/json' });
  }
});
