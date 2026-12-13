export async function verifyInBatches<T>(inputs: readonly T[], verify: (input: T) => Promise<void>): Promise<void> {
  const batchSize = 16
  for (let start = 0; start < inputs.length; start += batchSize) {
    const batch = inputs.slice(start, start + batchSize)
    const results = await Promise.allSettled(batch.map(verify))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
}
