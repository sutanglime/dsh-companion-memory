# coding: utf-8
"""dsh-companion-memory 的本地 embedding 侧车。

由 lib/embedder.js 以常驻子进程方式拉起，协议是行分隔 JSON：
  请求: {"id": 1, "texts": ["...", "..."]}
  响应: {"id": 1, "vectors": [[...], ...]}
   或   {"id": 1, "error": "..."}

依赖 fastembed（ONNX Runtime 版 sentence-transformers）：
  pip install fastembed onnxruntime
首次运行会下载模型；之后从 cache-dir 读取。
"""
import argparse
import json
import sys


def main():
    # Windows 控制台默认编码不是 UTF-8，这里统一成 UTF-8 行协议。
    try:
        sys.stdin.reconfigure(encoding='utf-8')
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

    ap = argparse.ArgumentParser()
    ap.add_argument('--model', default='BAAI/bge-small-zh-v1.5')
    ap.add_argument('--cache-dir', default=None)
    args = ap.parse_args()

    try:
        from fastembed import TextEmbedding
    except Exception as error:  # pragma: no cover - 环境问题
        print(json.dumps({'id': None, 'error': 'fastembed 不可用: %s' % error}), flush=True)
        return 1

    try:
        emb = TextEmbedding(args.model, cache_dir=args.cache_dir) if args.cache_dir else TextEmbedding(args.model)
    except Exception as error:
        print(json.dumps({'id': None, 'error': '模型加载失败: %s' % error}), flush=True)
        return 1

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as error:
            print(json.dumps({'id': None, 'error': 'bad json: %s' % error}), flush=True)
            continue
        rid = req.get('id')
        texts = req.get('texts') or []
        try:
            vectors = [list(map(float, v)) for v in emb.embed(texts)]
            print(json.dumps({'id': rid, 'vectors': vectors}), flush=True)
        except Exception as error:
            print(json.dumps({'id': rid, 'error': str(error)}), flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
