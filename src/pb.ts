import PocketBase from "pocketbase";
import { roomHeaders } from "@/lib/room";

const pb = new PocketBase(import.meta.env.VITE_PB_URL || "http://127.0.0.1:8090");
pb.autoCancellation(false);

// Every REST call carries the current room's headers (game code, co-host
// code) so the server can scope what it returns. See src/lib/room.ts.
pb.beforeSend = (url, options) => {
  const extra = roomHeaders();
  if (Object.keys(extra).length) {
    options.headers = { ...extra, ...(options.headers as Record<string, string> | undefined) };
  }
  return { url, options };
};

export default pb;
