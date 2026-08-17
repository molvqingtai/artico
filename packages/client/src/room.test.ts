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
  getTracks() {
    return [];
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

  test("leave detaches call listeners so no leave events fire during close", () => {
    const { signaling, room } = setup();
    joinPeer(signaling, "peer-a", "open");
    joinPeer(signaling, "peer-b", "open");
    const leaves: string[] = [];
    room.on("leave", (peerId) => {
      leaves.push(peerId);
    });

    room.leave();
    expect(leaves).toEqual([]);
  });
});
