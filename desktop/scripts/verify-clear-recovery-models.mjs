import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

const root = process.env.TRAININGAPP_TEST_FAST_MODELS;
if (!root) throw new Error('Set TRAININGAPP_TEST_FAST_MODELS to the verified real desktop model directory.');

const required = [
  ['lfm2-1.2b-rag/model.gguf', 730894048, '5e4d123cd76dd38a1b55f86a5e1f5fa579e452ff89fa636709edbecd3513db0a'],
  ['bge-small-en-v1.5/onnx/model.onnx', 133093490, '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35'],
  ['ettin-reranker-32m-v1/onnx/model_quantized.onnx', 33011117, 'b50a13a19904219c073831e5d252321471d5db7399a88bb0def846f75a75d815'],
];

for (const [name, bytes, expected] of required) {
  const file = path.join(root, name);
  const info = await stat(file);
  if (!info.isFile() || info.size !== bytes) throw new Error('Unexpected model size: ' + name);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  const actual = digest.digest('hex');
  if (actual !== expected) throw new Error('Model checksum mismatch: ' + name);
  console.log(name + ' ' + bytes + ' bytes ' + actual);
}
