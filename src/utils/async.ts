/** Bounded, order-preserving async work without creating one promise per file. */
export async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, visit: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const workers = Math.min(items.length, Math.max(1, Math.floor(concurrency) || 1));
    await Promise.all(Array.from({ length: workers }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await visit(items[index], index);
        }
    }));
    return results;
}
