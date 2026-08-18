import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "eventemitter3";

import { Room } from "~/room";

// ── Test doubles over the real Call/Peer boundary ────────────────────────────

interface FakeDataChannel {
  readyState: string;
  label: string;
  sent: string[];
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: unknown) => void) | null;
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  static nextReadyState = "open";

  channel?: FakeDataChannel;
  addedTracks: unknown[] = [];

  constructor() {
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label: string): FakeDataChannel {
    this.channel = {
      readyState: FakePeerConnection.nextReadyState,
      label,
      sent: [],
      send(data: string) {
        this.sent.push(data);
      },
      close() {
        // Fake: closing does not change recorded state.
      },
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
    };
    return this.channel;
  }

  addTrack(track: unknown) {
    this.addedTracks.push(track);
    return {};
  }

  removeTrack() {
    // Fake: nothing to remove.
  }
  getSenders() {
    return [];
  }
  close() {
    // Fake: nothing to close.
  }
  restartIce() {
    // Fake: no ICE to restart.
  }
  async setLocalDescription() {
    // Fake: negotiation is not simulated.
  }
  async setRemoteDescription() {
    // Fake: negotiation is not simulated.
  }
  async addIceCandidate() {
    // Fake: candidates are ignored.
  }
}

class FakeSignaling extends EventEmitter {
  readonly id = "self";
  readonly state = "ready";
  joins: { roomId: string; metadata?: string }[] = [];

  connect() {
    // Fake: already connected.
  }
  disconnect() {
    // Fake: nothing to disconnect.
  }
  signal() {
    // Fake: outbound signals are ignored.
  }
  join(roomId: string, metadata?: string) {
    this.joins.push({ roomId, metadata });
  }
}

class FakeMediaStream {
  readonly id = "stream-id";
  #tracks: unknown[];

  constructor(tracks: unknown[] = []) {
    this.#tracks = tracks;
  }

  getTracks() {
    return this.#tracks;
  }
}

const originalRTCPeerConnection = globalThis.RTCPeerConnection;
const originalMediaStream = globalThis.MediaStream;

describe("Room call failure isolation", () => {
  beforeEach(() => {
    FakePeerConnection.instances = [];
    FakePeerConnection.nextReadyState = "open";
    globalThis.RTCPeerConnection =
      FakePeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
  });

  afterEach(() => {
    globalThis.RTCPeerConnection = originalRTCPeerConnection;
    globalThis.MediaStream = originalMediaStream;
  });

  const setup = () => {
    const signaling = new FakeSignaling();
    const room = new Room({ signaling, roomId: "room-id" });
    return { signaling, room };
  };

  const joinPeer = (
    signaling: FakeSignaling,
    peerId: string,
    readyState: string,
  ) => {
    FakePeerConnection.nextReadyState = readyState;
    signaling.emit("join", "room-id", peerId, undefined);
  };

  const channelOf = (index: number) => {
    const channel = FakePeerConnection.instances[index]?.channel;
    if (!channel) {
      throw new Error("fake channel missing");
    }
    return channel;
  };

  test("send skips pending calls and delivers only to ready calls", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-unready", "connecting");
    joinPeer(signaling, "peer-ready", "open");

    expect(() => room.send("hello")).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
    expect(channelOf(1).sent).toEqual(["hello"]);
  });

  test("send skips a pending first call and still delivers to a later ready call", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-pending-first", "connecting");
    joinPeer(signaling, "peer-ready-second", "open");

    expect(() => room.send("hello")).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
    expect(channelOf(1).sent).toEqual(["hello"]);
  });

  test("send with every call pending delivers nothing and does not throw", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-a", "connecting");
    joinPeer(signaling, "peer-b", "connecting");

    expect(() => room.send("hello")).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
    expect(channelOf(1).sent).toEqual([]);
  });

  test("send to a targeted pending call skips it without throwing", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-pending", "connecting");
    joinPeer(signaling, "peer-ready", "open");

    expect(() => room.send("hello", "peer-pending")).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
    expect(channelOf(1).sent).toEqual([]);
  });

  test("send replays nothing when a skipped pending call later becomes ready", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-pending", "connecting");

    expect(() => room.send("hello")).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);

    // The call becomes ready later: the skipped message is not replayed.
    channelOf(0).readyState = "open";
    expect(channelOf(0).sent).toEqual([]);

    // An explicit new send reaches the now-ready call exactly once.
    expect(() => room.send("later")).not.toThrow();
    expect(channelOf(0).sent).toEqual(["later"]);
  });

  test("send isolates a ready call's failure and rethrows the first value after attempting the rest", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-throwing", "open");
    joinPeer(signaling, "peer-ready", "open");
    const failure = new Error("channel exploded");
    channelOf(0).send = () => {
      throw failure;
    };

    let caught: unknown;
    try {
      room.send("hello");
      expect.unreachable("must rethrow");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    expect(channelOf(1).sent).toEqual(["hello"]);
  });

  test("send to every call succeeds when all calls are ready", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-a", "open");
    joinPeer(signaling, "peer-b", "open");

    expect(() => room.send("hello")).not.toThrow();
    expect(channelOf(0).sent).toEqual(["hello"]);
    expect(channelOf(1).sent).toEqual(["hello"]);
  });

  test("send accepts a single string target", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-a", "open");
    joinPeer(signaling, "peer-b", "open");

    expect(() => room.send("hello", "peer-b")).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
    expect(channelOf(1).sent).toEqual(["hello"]);
  });

  test("send only attempts the explicitly targeted calls", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-unready", "connecting");
    joinPeer(signaling, "peer-ready", "open");

    expect(() => room.send("hello", ["peer-ready"])).not.toThrow();
    expect(channelOf(1).sent).toEqual(["hello"]);
  });

  test("send ignores unknown targets without throwing", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-ready", "open");

    expect(() => room.send("hello", ["missing"])).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
  });

  test("send with an empty target array attempts no call and does not throw", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-ready", "open");

    expect(() => room.send("hello", [])).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
  });

  test("addStream skips pending calls entirely: no metadata message and no stream", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-unready", "connecting");
    joinPeer(signaling, "peer-ready", "open");
    const track = { id: "track-1" };
    const stream = new FakeMediaStream([track]) as unknown as MediaStream;

    expect(() => room.addStream(stream, "meta")).not.toThrow();
    // Pending call: whole Call.addStream skipped — no stream-meta message, no track.
    expect(channelOf(0).sent).toEqual([]);
    expect(FakePeerConnection.instances[0]?.addedTracks).toEqual([]);
    // Ready call: the whole Call.addStream runs — metadata message and track.
    expect(channelOf(1).sent).toHaveLength(1);
    expect(JSON.parse(channelOf(1).sent[0] ?? "")).toMatchObject({
      type: "[artico]",
    });
    expect(FakePeerConnection.instances[1]?.addedTracks).toEqual([track]);
  });

  test("addStream with every call pending adds nothing and does not throw", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-a", "connecting");
    const stream = new FakeMediaStream([
      { id: "track-1" },
    ]) as unknown as MediaStream;

    expect(() => room.addStream(stream)).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
    expect(FakePeerConnection.instances[0]?.addedTracks).toEqual([]);
  });

  test("addStream replays nothing when a skipped pending call later becomes ready", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-pending", "connecting");
    const track = { id: "track-1" };
    const stream = new FakeMediaStream([track]) as unknown as MediaStream;

    expect(() => room.addStream(stream, "meta")).not.toThrow();
    expect(channelOf(0).sent).toEqual([]);
    expect(FakePeerConnection.instances[0]?.addedTracks).toEqual([]);

    // The call becomes ready later: neither the metadata nor the stream is replayed.
    channelOf(0).readyState = "open";
    expect(channelOf(0).sent).toEqual([]);
    expect(FakePeerConnection.instances[0]?.addedTracks).toEqual([]);

    // An explicit new addStream reaches the now-ready call exactly once.
    expect(() => room.addStream(stream, "meta")).not.toThrow();
    expect(channelOf(0).sent).toHaveLength(1);
    expect(FakePeerConnection.instances[0]?.addedTracks).toEqual([track]);
  });

  test("addStream isolates a ready call's failure and rethrows the first value after attempting the rest", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-throwing", "open");
    joinPeer(signaling, "peer-ready", "open");
    const failure = new Error("channel exploded");
    channelOf(0).send = () => {
      throw failure;
    };
    const stream = new FakeMediaStream([
      { id: "track-1" },
    ]) as unknown as MediaStream;

    let caught: unknown;
    try {
      room.addStream(stream);
      expect.unreachable("must rethrow");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    // The other ready call still received the whole addStream.
    expect(channelOf(1).sent).toHaveLength(1);
    expect(FakePeerConnection.instances[1]?.addedTracks).toEqual([
      { id: "track-1" },
    ]);
  });

  test("leave hangs up every call even when one hangup fails", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-a", "open");
    joinPeer(signaling, "peer-b", "open");
    const closed: string[] = [];
    for (const [index, pc] of FakePeerConnection.instances.entries()) {
      const channel = pc.channel;
      if (!channel) {
        throw new Error("fake channel missing");
      }
      channel.close = () => {
        closed.push(index === 0 ? "peer-a" : "peer-b");
        if (index === 0) {
          throw new Error("hangup failed");
        }
      };
    }

    expect(() => room.leave()).toThrow("hangup failed");
    expect(closed).toEqual(["peer-a", "peer-b"]);
  });

  test("leave still emits close when a hangup fails", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-a", "open");
    const channel = channelOf(0);
    channel.close = () => {
      throw new Error("hangup failed");
    };
    let closeEmitted = false;
    room.on("close", () => {
      closeEmitted = true;
    });

    expect(() => room.leave()).toThrow("hangup failed");
    expect(closeEmitted).toBe(true);
  });

  test("leave rethrows a falsy non-Error hangup failure as-is", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-a", "open");
    const channel = channelOf(0);
    channel.close = () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw undefined;
    };

    let caught: unknown = "sentinel";
    try {
      room.leave();
      expect.unreachable("must rethrow");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeUndefined();
  });
});
