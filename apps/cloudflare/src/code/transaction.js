// A binding's `this.env.DB.transaction(attempt)`, loaded into its isolate next to `harness.js`.
//
// Nothing is locked, since the binding's code runs far from the database: `attempt` reads through
// `tx`, which notes the version of each document, and its writes are kept until it returns. They
// are then committed in one call, which applies them only if every document read is as it was. If
// one is not, `attempt` runs again on what is there now.

/** How often a transaction is tried before its conflict is the caller's to deal with. */
const MAX_ATTEMPTS = 8;

/** Run `attempt` until what it read held while its writes were applied; what it returned. */
export async function transact(host, attempt) {
  if (typeof attempt !== "function") throw new TypeError("transaction() takes a function of the transaction: DB.transaction(async (tx) => { ... })");
  for (let n = 1; ; n++) {
    const transaction = new Transaction(host);
    let result;
    try {
      result = await attempt(transaction.tx);
    } finally {
      transaction.end();
    }
    if (transaction.operations.length === 0) return result;
    try {
      await host.dbCommit({ operations: transaction.operations, reads: [...transaction.reads.values()] });
      return result;
    } catch (err) {
      if (err?.code !== "VERSION_CONFLICT" || !err.details?.staleRead || n >= MAX_ATTEMPTS) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * n));
  }
}

/** One attempt: `tx`, as code holds it, and what it read and wrote through it. */
class Transaction {
  /** What each path was when first read: read again and found different, the commit notices. */
  reads = new Map();
  operations = [];
  #written = new Set();
  #host;
  #open = true;

  constructor(host) {
    this.#host = host;
    this.tx = Object.freeze({
      get: (path) => this.#get(path),
      query: (query) => this.#query(query),
      create: (collection, data, options) => this.#write({ op: "create", collection, data, ...(options?.id === undefined ? {} : { id: options.id }) }),
      update: (path, patch) => this.#write({ op: "update", path, data: patch }),
      delete: (path) => this.#write({ op: "delete", path }),
      batch: (operations) => {
        for (const operation of operations) this.#write(operation);
      },
    });
  }

  end() {
    this.#open = false;
  }

  async #get(path) {
    this.#assertOpen();
    if (this.#written.has(path)) throw new Error(`The transaction already wrote '${path}': read a document before writing it.`);
    const record = await this.#host.dbGet(path);
    this.#note(path, record);
    return record;
  }

  async #query(query) {
    this.#assertOpen();
    if (this.operations.length > 0) throw new Error("The transaction already wrote something, which a query would not find: query before writing.");
    const response = await this.#host.dbQuery(query);
    for (const record of response.records) this.#note(record.path, record);
    return response;
  }

  #note(path, record) {
    if (!this.reads.has(path)) this.reads.set(path, { path, version: record?.version ?? null, createdAt: record?.createdAt ?? null });
  }

  #write(operation) {
    this.#assertOpen();
    // As it is now, whatever the code does with the object next.
    this.operations.push(structuredClone(operation));
    this.#written.add(operation.op === "create" ? `${operation.collection}/${operation.id}` : operation.path);
  }

  #assertOpen() {
    if (!this.#open) throw new Error("This transaction already ended: await everything it does before its function returns.");
  }
}
