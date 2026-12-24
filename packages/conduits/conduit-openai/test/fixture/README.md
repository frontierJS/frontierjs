# Fixtures — two conforming servers (FJS-D889)

Ollama passed every row on 2026-12-23 with `qwen3.5:2b`; llama.cpp is
**unproved**. Start one, then:

```sh
# Ollama
ollama serve &
ollama pull qwen2.5:0.5b
FIXTURE_URL=http://127.0.0.1:11434 FIXTURE_MODEL=qwen2.5:0.5b bun run drive

# llama.cpp — one binary, one GGUF
llama-server -m qwen2.5-0.5b-instruct-q4_k_m.gguf --port 8080 --embeddings &
FIXTURE_URL=http://127.0.0.1:8080 FIXTURE_MODEL=qwen2.5-0.5b bun run drive
```

A reasoning model spends the token cap before it answers, so turn it off. This is the run that passed:

```sh
FIXTURE_URL=http://127.0.0.1:11434 FIXTURE_MODEL=qwen3.5:2b FIXTURE_EMBED_MODEL=nomic-embed-text:latest \
  FIXTURE_EXTRA='{"reasoning_effort":"none"}' bun run drive
```

`FIXTURE_KEY` is optional; both servers ignore the bearer and conduit still
needs a ref that resolves, so the drive hands them a dummy.
