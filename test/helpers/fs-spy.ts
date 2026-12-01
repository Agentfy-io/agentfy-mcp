// A LocalFs wrapper that records every call (method name + first path
// argument) and lets a test override individual methods.

import {
  type LocalFs,
  type LocalHandle,
  nodeFs,
} from "../../src/localfiles.js";

export interface FsCall {
  readonly op: string;
  readonly path?: string;
}

export interface FsSpy {
  readonly fs: LocalFs;
  readonly calls: FsCall[];
  /** Calls whose op matches. */
  count(op?: string): number;
  reset(): void;
}

type Overrides = Partial<LocalFs> & {
  /** Wraps every opened handle. */
  handle?: (h: LocalHandle, path: string) => LocalHandle;
};

export function spyFs(o: Overrides = {}, inner: LocalFs = nodeFs): FsSpy {
  const calls: FsCall[] = [];
  const pick = <K extends keyof LocalFs>(k: K): LocalFs[K] =>
    (o[k] ?? inner[k]) as LocalFs[K];

  const wrapHandle = (h: LocalHandle, p: string): LocalHandle => {
    const base = o.handle ? o.handle(h, p) : h;
    return {
      read: (...a) => {
        calls.push({ op: "handle.read", path: p });
        return base.read(...a);
      },
      write: (...a) => {
        calls.push({ op: "handle.write", path: p });
        return base.write(...a);
      },
      stat: () => {
        calls.push({ op: "handle.stat", path: p });
        return base.stat();
      },
      chmod: (m) => {
        calls.push({ op: "handle.chmod", path: p });
        return base.chmod(m);
      },
      close: () => {
        calls.push({ op: "handle.close", path: p });
        return base.close();
      },
    };
  };

  const fs: LocalFs = {
    realpath: (p) => {
      calls.push({ op: "realpath", path: p });
      return pick("realpath")(p);
    },
    lstat: (p) => {
      calls.push({ op: "lstat", path: p });
      return pick("lstat")(p);
    },
    open: async (p, flags, mode) => {
      calls.push({ op: "open", path: p });
      return wrapHandle(await pick("open")(p, flags, mode), p);
    },
    mkdir: (p, mode) => {
      calls.push({ op: "mkdir", path: p });
      return pick("mkdir")(p, mode);
    },
    readdir: (p) => {
      calls.push({ op: "readdir", path: p });
      return pick("readdir")(p);
    },
    link: (a, b) => {
      calls.push({ op: "link", path: b });
      return pick("link")(a, b);
    },
    copyFileExclusive: (a, b) => {
      calls.push({ op: "copyFileExclusive", path: b });
      return pick("copyFileExclusive")(a, b);
    },
    unlink: (p) => {
      calls.push({ op: "unlink", path: p });
      return pick("unlink")(p);
    },
    writeFile: (p, d) => {
      calls.push({ op: "writeFile", path: p });
      return pick("writeFile")(p, d);
    },
  };

  return {
    fs,
    calls,
    count: (op) =>
      op === undefined ? calls.length : calls.filter((c) => c.op === op).length,
    reset: () => {
      calls.length = 0;
    },
  };
}

/** An errno-style error, as Node's fs raises them. */
export function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}
