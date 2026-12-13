import {
  AutoModel,
  AutoTokenizer,
  type PreTrainedModel,
  type PreTrainedTokenizer,
} from "@huggingface/transformers";

export type EmbeddingWorkerInitRequest = {
  id: number;
  type: "init";
  modelId: string;
  dtype: NonNullable<Parameters<typeof AutoModel.from_pretrained>[1]>["dtype"];
};

export type EmbeddingWorkerEmbedRequest = {
  id: number;
  type: "embed";
  query: string;
};

export type EmbeddingWorkerRequest =
  EmbeddingWorkerInitRequest | EmbeddingWorkerEmbedRequest;

export type EmbeddingWorkerResponse =
  | { id: number; ok: true; type: "init" }
  | { id: number; ok: true; type: "embed"; embedding: number[] }
  | { id: number; ok: false; error: string };

let tokenizer: PreTrainedTokenizer | null = null;
let model: PreTrainedModel | null = null;

async function handleMessage(
  msg: EmbeddingWorkerRequest,
): Promise<EmbeddingWorkerResponse> {
  if (msg.type === "init") {
    tokenizer = await AutoTokenizer.from_pretrained(msg.modelId);
    model = await AutoModel.from_pretrained(msg.modelId, {
      dtype: msg.dtype,
    });
    return { id: msg.id, ok: true, type: "init" };
  }

  if (!tokenizer || !model) {
    return {
      id: msg.id,
      ok: false,
      error: "Embedding worker model is not initialized.",
    };
  }

  const inputs = await tokenizer([msg.query], {
    padding: true,
    truncation: true,
  });
  const output = (await model(inputs)) as {
    sentence_embedding: { tolist: () => number[][] };
  };
  const queryEmbedding = output.sentence_embedding.tolist()[0] ?? [];
  return { id: msg.id, ok: true, type: "embed", embedding: queryEmbedding };
}

globalThis.addEventListener(
  "message",
  (event: MessageEvent<EmbeddingWorkerRequest>) => {
    const req = event.data;
    if (!req || typeof req.id !== "number") {
      return;
    }
    void handleMessage(req)
      .then((res) => {
        globalThis.postMessage(res);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const failRes: EmbeddingWorkerResponse = {
          id: req.id,
          ok: false,
          error: message,
        };
        globalThis.postMessage(failRes);
      });
  },
);
