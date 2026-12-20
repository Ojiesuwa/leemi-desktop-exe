import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { z } from "zod";
import "./MainPage.css";
import Video from "../../assets/bg.mp4";
import ConnectionUI from "../../component/ConnectionUI/ConnectionUI";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  where,
  type DocumentReference,
} from "firebase/firestore";
import { db } from "../../firebase/config"; // adjust to wherever your firestore `db` is exported

/* ---------- Payload types (validated, because they arrive over the network) ---------- */

const SongContentSchema = z.object({
  type: z.literal("song"),
  verse: z.string(),
});

const ScriptureContentSchema = z.object({
  type: z.literal("bible"),
  bible: z.string(), // book name, e.g. "John"
  chapter: z.string(),
  verse: z.string(),
  text: z.string(),
});

export const PreviewContentSchema = z.discriminatedUnion("type", [
  SongContentSchema,
  ScriptureContentSchema,
]);

export type SongContent = z.infer<typeof SongContentSchema>;
export type ScriptureContent = z.infer<typeof ScriptureContentSchema>;
/** The desktop state that decides what is on screen */
export type PreviewContent = z.infer<typeof PreviewContentSchema>;

/** Everything that travels over the data channel, in both directions */
export const MessageSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("content"),
    content: PreviewContentSchema.nullable(),
  }), // phone -> desktop
  z.object({ kind: z.literal("ready") }), // desktop -> phone, channel is live
  z.object({ kind: z.literal("ack") }), // desktop -> phone, content was received
]);
export type Message = z.infer<typeof MessageSchema>;

/* ---------- Signaling config ---------- */

const COLLECTION = "Connection";
const CODE_LENGTH = 5;
// No I, O, 0 or 1, so a code read off a screen can't be misread
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DOC_TTL_MS = 12 * 60 * 60 * 1000;

// Same Wi-Fi needs no server at all (host candidates). STUN is only a fallback.
const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
};

type SessionDescription = { type: RTCSdpType; sdp: string };

type ConnectionDoc = {
  session: string | null; // id of the phone's current attempt
  offer: SessionDescription | null; // written by the phone
  answer: SessionDescription | null; // written by this desktop
  answerFor: string | null; // the session that `answer` belongs to
};

type ConnectionRef = DocumentReference;

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  // 256 is divisible by 32, so there is no modulo bias
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join(
    "",
  );
}

/** Creates Connection/{code} and returns it. Retries if the code is taken. */
async function reserveConnection() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomCode();
    const ref = doc(db, COLLECTION, code);
    const existing = await getDoc(ref);
    if (existing.exists()) continue;

    const initial: ConnectionDoc = {
      session: null,
      offer: null,
      answer: null,
      answerFor: null,
    };
    await setDoc(ref, {
      ...initial,
      createdAt: new Date(),
      expireAt: new Date(Date.now() + DOC_TTL_MS), // for a Firestore TTL policy
    });
    return { code, ref };
  }
  throw new Error("Could not reserve a connection code");
}

/** Best-effort cleanup of the doc and its candidate subcollections */
async function removeConnection(ref: ConnectionRef) {
  try {
    for (const name of ["offerCandidates", "answerCandidates"]) {
      const snapshot = await getDocs(collection(ref, name));
      await Promise.all(snapshot.docs.map((d) => deleteDoc(d.ref)));
    }
    await deleteDoc(ref);
  } catch (error) {
    console.warn("Could not clean up connection", error);
  }
}

function candidateToDoc(candidate: RTCIceCandidate, session: string) {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    session,
    expireAt: new Date(Date.now() + DOC_TTL_MS),
  };
}

function send(channel: RTCDataChannel, message: Message) {
  if (channel.readyState === "open") channel.send(JSON.stringify(message));
}

function parseMessage(raw: unknown) {
  if (typeof raw !== "string") return null;
  try {
    const result = MessageSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/* ---------- Main page ---------- */

export default function MainPage() {
  const [content, setContent] = useState<PreviewContent | null>(null);
  const [code, setCode] = useState("");
  const [isConnected, setIsConnected] = useState(false);

  useEffect(() => {
    let disposed = false;
    let connection: ConnectionRef | null = null;
    let unsubscribeDoc: () => void = () => {};
    let unsubscribeCandidates: () => void = () => {};
    let peer: RTCPeerConnection | null = null;
    let activeSession: string | null = null;

    const closePeer = () => {
      unsubscribeCandidates();
      unsubscribeCandidates = () => {};
      if (peer) {
        peer.ondatachannel = null;
        peer.onicecandidate = null;
        peer.onconnectionstatechange = null;
        peer.close();
      }
      peer = null;
      activeSession = null;
      setIsConnected(false);
    };

    // The phone sends an offer; this desktop answers it.
    const acceptOffer = async (
      ref: ConnectionRef,
      session: string,
      offer: SessionDescription,
    ) => {
      closePeer(); // a new attempt from the phone replaces any old one
      activeSession = session;

      const pc = new RTCPeerConnection(RTC_CONFIG);
      peer = pc;

      pc.onicecandidate = (e) => {
        if (!e.candidate) return;
        addDoc(
          collection(ref, "answerCandidates"),
          candidateToDoc(e.candidate, session),
        ).catch(console.error);
      };

      pc.onconnectionstatechange = () => {
        if (activeSession !== session) return;
        if (
          pc.connectionState === "failed" ||
          pc.connectionState === "closed"
        ) {
          setIsConnected(false);
        }
      };

      pc.ondatachannel = (e) => {
        const channel = e.channel;

        const handleOpen = () => {
          if (activeSession !== session) return;
          setIsConnected(true);
          send(channel, { kind: "ready" });
        };

        channel.onopen = handleOpen;
        if (channel.readyState === "open") handleOpen();

        channel.onclose = () => {
          if (activeSession === session) setIsConnected(false);
        };

        channel.onmessage = (event) => {
          const message = parseMessage(event.data);
          if (!message) {
            console.warn("Ignored an invalid message from the phone");
            return;
          }
          if (message.kind === "content") {
            setContent(message.content);
            send(channel, { kind: "ack" });
          }
        };
      };

      await pc.setRemoteDescription(offer);
      if (activeSession !== session) return;

      await pc.setLocalDescription(await pc.createAnswer());
      const local = pc.localDescription;
      if (activeSession !== session || !local) return;

      await updateDoc(ref, {
        answer: { type: local.type, sdp: local.sdp },
        answerFor: session,
      });
      if (activeSession !== session) return;

      // Subscribing after the remote description is set means candidates
      // can be applied the moment they arrive.
      unsubscribeCandidates = onSnapshot(
        query(
          collection(ref, "offerCandidates"),
          where("session", "==", session),
        ),
        (snapshot) => {
          snapshot.docChanges().forEach((change) => {
            if (change.type !== "added") return;
            const { candidate, sdpMid, sdpMLineIndex } = change.doc.data();
            pc.addIceCandidate({ candidate, sdpMid, sdpMLineIndex }).catch(
              console.error,
            );
          });
        },
      );
    };

    (async () => {
      const reserved = await reserveConnection();
      if (disposed) {
        await removeConnection(reserved.ref);
        return;
      }

      connection = reserved.ref;
      setCode(reserved.code);

      unsubscribeDoc = onSnapshot(reserved.ref, (snapshot) => {
        const data = snapshot.data() as ConnectionDoc | undefined;
        if (!data?.offer || !data.session) return;
        if (data.session === activeSession) return; // already handling this one
        acceptOffer(reserved.ref, data.session, data.offer).catch(
          console.error,
        );
      });
    })().catch(console.error);

    return () => {
      disposed = true;
      unsubscribeDoc();
      closePeer();
      if (connection) removeConnection(connection);
    };
  }, []);

  return (
    <div className="main-page">
      {!isConnected && code && <ConnectionUI code={code} />}
      <video src={Video} muted autoPlay loop></video>

      {content?.type === "bible" && (
        <ScriptureRender
          book={content.bible}
          chapter={content.chapter}
          verse={content.verse}
          text={content.text}
        />
      )}

      {content?.type === "song" && <SongRender verse={content.verse} />}
    </div>
  );
}

/* ---------- Fit-to-screen hook ---------- */

// Font size limits as a fraction of the container's height
const MAX_RATIO = 0.09; // short verses never exceed ~9% of screen height
const MIN_RATIO = 0.035; // long verses never go below ~3.5% of screen height

function useFitText(
  containerRef: RefObject<HTMLDivElement | null>,
  textRef: RefObject<HTMLParagraphElement | null>,
  refLineRef: RefObject<HTMLParagraphElement | null> | undefined,
  trigger: string,
) {
  useLayoutEffect(() => {
    const container = containerRef.current;
    const paragraph = textRef.current;
    if (!container || !paragraph) return;

    const refLine = refLineRef?.current ?? null;

    const fit = () => {
      const cs = getComputedStyle(container);
      const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
      const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      const refSpace = refLine
        ? refLine.offsetHeight + parseFloat(getComputedStyle(refLine).marginTop)
        : 0;

      const maxWidth = container.clientWidth - padX;
      const maxHeight = container.clientHeight - padY - refSpace;
      if (maxWidth <= 0 || maxHeight <= 0) return;

      const floor = Math.max(
        12,
        Math.floor(container.clientHeight * MIN_RATIO),
      );
      const ceiling = Math.max(
        floor,
        Math.floor(container.clientHeight * MAX_RATIO),
      );

      let min = floor;
      let max = ceiling;
      let best = floor;

      while (min <= max) {
        const size = Math.floor((min + max) / 2);
        paragraph.style.fontSize = `${size}px`;

        const fits =
          paragraph.scrollHeight <= maxHeight &&
          paragraph.scrollWidth <= maxWidth;

        if (fits) {
          best = size;
          min = size + 1;
        } else {
          max = size - 1;
        }
      }

      paragraph.style.fontSize = `${best}px`;
    };

    fit();

    const observer = new ResizeObserver(fit);
    observer.observe(container);
    document.fonts?.ready.then(fit);

    return () => observer.disconnect();
  }, [containerRef, textRef, refLineRef, trigger]);
}

/* ---------- Scripture ---------- */

interface ScriptureRenderParam {
  book: string;
  chapter: string;
  verse: string;
  text: string;
}

function ScriptureRender({ book, chapter, verse, text }: ScriptureRenderParam) {
  const containerRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLParagraphElement>(null);
  const refLineRef = useRef<HTMLParagraphElement>(null);

  useFitText(
    containerRef,
    textRef,
    refLineRef,
    `${book}|${chapter}|${verse}|${text}`,
  );

  return (
    <div className="scripture-render" ref={containerRef}>
      <p className="verse" ref={textRef}>
        {text}
      </p>
      <p className="ref" ref={refLineRef}>
        {book} {chapter}:{verse} (KJV)
      </p>
    </div>
  );
}

/* ---------- Song ---------- */

interface SongRenderParam {
  verse: string;
}

function SongRender({ verse }: SongRenderParam) {
  const containerRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLParagraphElement>(null);

  // Songs have no reference line
  useFitText(containerRef, textRef, undefined, verse);

  return (
    <div className="scripture-render" ref={containerRef}>
      <p className="verse" ref={textRef}>
        {verse}
      </p>
    </div>
  );
}
