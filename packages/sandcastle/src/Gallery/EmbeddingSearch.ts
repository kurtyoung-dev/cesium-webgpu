import {
  AutoModel,
  AutoTokenizer,
  PreTrainedModel,
  PreTrainedTokenizer,
} from "@huggingface/transformers";
import { GalleryItem } from "./GalleryItemStore";
import type {
  EmbeddingWorkerRequest,
  EmbeddingWorkerResponse,
} from "./embeddingSearchWorker";

export interface VectorSearchResult {
  score: number;
  distance: number;
  url: string;
  id: string;
  title: string;
  thumbnail: string;
  lineCount: number;
  description: string;
  labels: string[];
}

type Embeddings = {
  id: string;
  model: string;
  dtype: string;
  embeddings: Record<string, number[]>;
};

class EmbeddingSearch {
  private galleryList: GalleryItem[] | null = null;
  private embeddings: Record<string, number[]> | null = null;
  private tokenizer: PreTrainedTokenizer | null = null;
  private model: PreTrainedModel | null = null;
  private worker: Worker | null = null;
  private workerReady = false;
  private nextRequestId = 1;
  private pendingWorkerRequests = new Map<
    number,
    {
      resolve: (res: EmbeddingWorkerResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  private onInitializedCallbacks: (() => void)[] = [];
  private onUnavailableCallbacks: (() => void)[] = [];
  embeddingsAvailable = true;

  get isInitialized(): boolean {
    return (
      !!this.galleryList &&
      !!this.embeddings &&
      (this.workerReady || (!!this.model && !!this.tokenizer))
    );
  }

  private postToWorker(
    req: EmbeddingWorkerRequest,
  ): Promise<EmbeddingWorkerResponse> {
    if (!this.worker) {
      return Promise.reject(new Error("Embedding worker is not active."));
    }
    return new Promise<EmbeddingWorkerResponse>((resolve, reject) => {
      this.pendingWorkerRequests.set(req.id, { resolve, reject });
      this.worker!.postMessage(req);
    });
  }

  private async tryInitializeWorker(
    modelId: string,
    dtype: NonNullable<
      Parameters<typeof AutoModel.from_pretrained>[1]
    >["dtype"],
  ): Promise<boolean> {
    if (typeof Worker === "undefined") {
      return false;
    }
    try {
      const worker = new Worker(
        new URL("./embeddingSearchWorker.ts", import.meta.url),
        { type: "module" },
      );
      worker.addEventListener(
        "message",
        (event: MessageEvent<EmbeddingWorkerResponse>) => {
          const res = event.data;
          if (!res || typeof res.id !== "number") {
            return;
          }
          const pending = this.pendingWorkerRequests.get(res.id);
          if (!pending) {
            return;
          }
          this.pendingWorkerRequests.delete(res.id);
          pending.resolve(res);
        },
      );
      worker.addEventListener("error", (err) => {
        for (const [, pending] of this.pendingWorkerRequests) {
          pending.reject(
            err instanceof ErrorEvent && err.error instanceof Error
              ? err.error
              : new Error("Embedding worker error"),
          );
        }
        this.pendingWorkerRequests.clear();
      });
      this.worker = worker;
      const id = this.nextRequestId++;
      const initRes = await this.postToWorker({
        id,
        type: "init",
        modelId,
        dtype,
      });
      if (initRes.ok && initRes.type === "init") {
        this.workerReady = true;
        return true;
      }
      worker.terminate();
      this.worker = null;
      return false;
    } catch {
      if (this.worker) {
        this.worker.terminate();
        this.worker = null;
      }
      return false;
    }
  }

  async initialize(galleryList: GalleryItem[]): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    this.galleryList = galleryList;

    const embeddingsResponse = await fetch("gallery/embeddings.json");
    const contentType = embeddingsResponse.headers.get("content-type");
    if (!embeddingsResponse.ok || !contentType?.includes("json")) {
      this.embeddingsAvailable = false;
      this.onUnavailableCallbacks.forEach((cb) => cb());
      return;
    }
    const embeddingsData: Embeddings = await embeddingsResponse.json();

    const modelId = embeddingsData.model;
    const dtype = embeddingsData.dtype as NonNullable<
      Parameters<typeof AutoModel.from_pretrained>[1]
    >["dtype"];
    this.embeddings = embeddingsData.embeddings;

    const offloaded = await this.tryInitializeWorker(modelId, dtype);
    if (!offloaded) {
      this.tokenizer = await AutoTokenizer.from_pretrained(modelId);
      this.model = await AutoModel.from_pretrained(modelId, {
        dtype,
      });
    }
    this.onInitializedCallbacks.forEach((callback) => callback());
  }

  onInitialized(callback: () => void): void {
    if (this.isInitialized) {
      callback();
    } else {
      this.onInitializedCallbacks.push(callback);
    }
  }

  onUnavailable(callback: () => void): void {
    if (!this.embeddingsAvailable) {
      callback();
    } else {
      this.onUnavailableCallbacks.push(callback);
    }
  }

  private cosineSimilarity(vecA: number[], vecB: number[]): number {
    if (vecA.length !== vecB.length) {
      throw new Error("Vectors must have the same length");
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < vecA.length; i++) {
      dotProduct += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }

    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  async search(
    query: string,
    limit: number = 10,
    filters?: Record<string, string | string[]> | null,
  ): Promise<VectorSearchResult[]> {
    if (!query || query.trim().length === 0) {
      return [];
    }
    if (!this.isInitialized) {
      return [];
    }

    let queryEmbedding: number[];
    if (this.workerReady && this.worker) {
      const id = this.nextRequestId++;
      const res = await this.postToWorker({
        id,
        type: "embed",
        query: query.trim(),
      });
      if (!res.ok || res.type !== "embed") {
        return [];
      }
      queryEmbedding = res.embedding;
    } else {
      const inputs = await this.tokenizer!([query.trim()], {
        padding: true,
        truncation: true,
      });

      const { sentence_embedding } = await this.model!(inputs);
      queryEmbedding = sentence_embedding.tolist()[0];
    }

    let itemsWithEmbeddings = this.galleryList!.filter(
      (item) => this.embeddings![item.id],
    );

    if (filters) {
      itemsWithEmbeddings = itemsWithEmbeddings.filter((item) => {
        if (typeof filters.labels === "string") {
          return item.labels.includes(filters.labels);
        }
        return false;
      });
    }

    const results = itemsWithEmbeddings.map((item) => {
      const embedding = this.embeddings![item.id];
      const score = this.cosineSimilarity(queryEmbedding, embedding);
      return {
        ...item,
        score,
        distance: 1 - score, // Convert similarity to distance
      };
    });

    results.sort((a, b) => b.score - a.score);
    const topResults = results.slice(0, limit);
    return topResults;
  }
}

const embeddingSearch = new EmbeddingSearch();

export async function initializeEmbeddingSearch(
  galleryList: GalleryItem[],
): Promise<void> {
  return embeddingSearch.initialize(galleryList);
}

export async function vectorSearch(
  query: string,
  limit: number = 10,
  filters?: Record<string, string | string[]> | null,
): Promise<VectorSearchResult[]> {
  return embeddingSearch.search(query, limit, filters);
}

export function onEmbeddingModelLoaded(callback: () => void): void {
  embeddingSearch.onInitialized(callback);
}

export function onEmbeddingSearchUnavailable(callback: () => void): void {
  embeddingSearch.onUnavailable(callback);
}
