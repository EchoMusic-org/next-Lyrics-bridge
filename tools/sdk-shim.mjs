// echo:plugin-sdk 的本地测试替身：awaitOperation 语义与宿主 sdk.mjs 完全一致
export function awaitOperation(operation) {
  return new Promise((resolve, reject) => {
    if (!operation) {
      reject(new Error('Unavailable operation'))
      return
    }
    const finish = () => {
      if (operation.state < 2) return
      operation.completed.disconnect(finish)
      if (operation.state === 2) resolve(operation.result)
      else {
        const error = new Error(operation.errorMessage)
        error.code = operation.errorCode
        reject(error)
      }
    }
    operation.completed.connect(finish)
    finish()
  })
}
