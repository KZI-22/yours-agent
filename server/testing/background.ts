import path from "node:path";
import type { TestContext } from "node:test";
import { BackgroundStore } from "../background/store.js";

/** Register before directory cleanup. Windows locks SQLite files until every handle closes. */
export function testDatabase(t: TestContext, root: string) {
  const stores: BackgroundStore[] = [];
  t.after(() => { for (const store of stores) store.close(); });
  return function openStore() {
    const store = new BackgroundStore(path.join(root, "background.sqlite"));
    stores.push(store);
    return store;
  };
}
