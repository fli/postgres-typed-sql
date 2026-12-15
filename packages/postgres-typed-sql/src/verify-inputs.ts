export async function verifyInBatches<T>(inputs: readonly T[], verify: (input: T) => Promise<void>): Promise<void> {
  const batchSize = 16
  for (let start = 0; start < inputs.length; start += batchSize) {
    const batch = inputs.slice(start, start + batchSize)
    const results = await Promise.allSettled(batch.map(verify))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
}

export async function mapInBatches<T, U>(items: readonly T[], run: (item: T) => Promise<U>): Promise<U[]> {
  const results: U[] = []
  for (let start = 0; start < items.length; start += 32) {
    const batch = await Promise.allSettled(items.slice(start, start + 32).map(run))
    for (const item of batch) {
      if (item.status === 'rejected') throw item.reason
      results.push(item.value)
    }
  }
  return results
}
