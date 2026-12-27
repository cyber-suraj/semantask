import { SocketEvents, type ClientConversation, type UIMessage } from "@semantask/types";

const mockHandlers = new Map<string, (payload: unknown) => void>();
const mockFindById = jest.fn();
const mockFetch = jest.fn();

jest.mock("socket.io-client", () => ({
    io: () => ({
        on: (event: string, handler: (payload: unknown) => void) => mockHandlers.set(event, handler),
        off: jest.fn(),
    }),
}));
jest.mock("@/hooks/socketListeners", () => ({ registerTaskSocketListeners: jest.fn() }));
jest.mock("@/lib/socket/socketConfig", () => ({
    getClientSocketUrl: () => "http://localhost",
    getInternalSocketServerUrl: () => "http://socket.test",
}));
jest.mock("next/server", () => ({
    NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) },
}), { virtual: true });
jest.mock("@/lib/utils/auth/requireAuthUser", () => ({
    requireAuthUser: async () => ({ user: { id: "alice" } }),
}));
jest.mock("@/lib/utils/auth/requireConversationAccess", () => ({
    requireConversationAccess: async () => ({}),
}));
jest.mock("@/lib/Db/db", () => ({ connectToDatabase: async () => {} }));
jest.mock("@/models/Message", () => ({
    __esModule: true,
    default: { findById: (...args: unknown[]) => mockFindById(...args) },
}));
jest.mock("@/server/normalizers/message.normalizer", () => ({
    normalizeMessage: (message: unknown) => message,
}));
jest.mock("@semantask/types/utils/internal-bridge-auth", () => ({
    createInternalRequestHeaders: () => ({ "Content-Type": "application/json" }),
}));

import { DELETE } from "../app/api/messages/[id]/delete/route";
import { registerGlobalSocketListeners } from "@/hooks/socketClient";
import useChatStore from "@/store/chat-store";

const message = (id: string, conversationId = "shared", day = 1): UIMessage => ({
    _id: id,
    conversationId,
    content: "Synthetic message " + id,
    messageType: "text",
    sender: { _id: "alice", username: "Alice" },
    createdAt: new Date(Date.UTC(2026, 0, day)),
    status: "sent",
    reactions: [{ emoji: "👍", users: ["bob"] }],
});

const conversation = (id: string, lastMessage: UIMessage): ClientConversation => ({
    _id: id,
    type: "direct",
    participants: [],
    isGroup: false,
    updatedAt: lastMessage.createdAt.toISOString(),
    lastMessage,
});

function seed() {
    const older = message("m1");
    const newest = message("m2", "shared", 3);
    const other = message("m3", "other", 2);
    const shared = conversation("shared", newest);
    useChatStore.setState({
        messagesByConversation: { shared: [older, newest] },
        conversations: [shared, conversation("other", other)],
        selectedConversation: shared,
        selectedConversationId: "shared",
    });
    return { older, newest, shared, other };
}

const deleted = (m: UIMessage) => ({ ...m, content: "This message was deleted", isDeleted: true });
const handleDeletion = (payload: unknown) => mockHandlers.get(SocketEvents.MESSAGE_DELETE)!(payload);

describe("live message deletion", () => {
    beforeAll(() => registerGlobalSocketListeners());
    afterEach(() => {
        jest.restoreAllMocks();
        mockFindById.mockReset();
        mockFetch.mockReset();
    });

    it("broadcasts the declared event contract and marks the actual stored message", async () => {
        const { newest } = seed();
        const saved = { ...newest, sender: "alice", save: jest.fn() };
        const populated = { ...deleted(newest), createdAt: newest.createdAt.toISOString() };
        const lookup = {
            populate: jest.fn().mockReturnThis(),
            lean: jest.fn().mockResolvedValue(populated),
        };
        mockFindById.mockResolvedValueOnce(saved).mockReturnValueOnce(lookup);
        mockFetch.mockResolvedValue({ ok: true });
        jest.spyOn(globalThis, "fetch").mockImplementation(mockFetch);

        const response = await DELETE(new Request("http://localhost/api/messages/m2/delete"), {
            params: Promise.resolve({ id: "m2" }),
        });
        expect(response.status).toBe(200);
        expect(saved.save).toHaveBeenCalled();
        const [url, request] = mockFetch.mock.calls[0];
        expect(url).toBe("http://socket.test/internal/message-deleted");
        const { conversationId, payload } = JSON.parse(request.body);
        expect(conversationId).toBe("shared");
        expect(payload).toEqual({ conversationId: "shared", messageId: "m2" });

        handleDeletion(payload);
        expect(useChatStore.getState().messagesByConversation.shared[1]).toEqual(deleted(newest));
    });

    it("retains timestamps, sender and other message fields, including the conversation preview", () => {
        const { newest, shared, older } = seed();
        handleDeletion({ conversationId: "shared", messageId: "m2" });
        const state = useChatStore.getState();
        expect(state.messagesByConversation.shared).toEqual([older, deleted(newest)]);
        expect(state.conversations.map(c => c._id)).toEqual(["shared", "other"]);
        expect(state.conversations[0]).toEqual({ ...shared, lastMessage: deleted(newest) });
        expect(state.selectedConversation).toEqual({ ...shared, lastMessage: deleted(newest) });
    });

    it("does not replace the newest preview when an older loaded message is deleted", () => {
        const { older, newest, shared } = seed();
        // Only an older page is currently in the loaded message cache.
        useChatStore.setState({ messagesByConversation: { shared: [older] } });
        handleDeletion({ conversationId: "shared", messageId: "m1" });
        const state = useChatStore.getState();
        expect(state.messagesByConversation.shared).toEqual([deleted(older)]);
        expect(state.conversations[0]).toEqual(shared);
        expect(state.conversations[0].lastMessage).toEqual(newest);
    });

    it("updates the conversation preview even if the conversation has not been opened", () => {
        const { newest, shared } = seed();
        useChatStore.setState({ messagesByConversation: {}, selectedConversation: null, selectedConversationId: null });
        handleDeletion({ conversationId: "shared", messageId: "m2" });
        const state = useChatStore.getState();
        expect(state.messagesByConversation).toEqual({});
        expect(state.conversations[0]).toEqual({ ...shared, lastMessage: deleted(newest) });
    });

    it("ignores unknown message IDs", () => {
        seed();
        const previous = useChatStore.getState();
        handleDeletion({ conversationId: "shared", messageId: "missing" });
        expect(useChatStore.getState().messagesByConversation).toEqual(previous.messagesByConversation);
        expect(useChatStore.getState().conversations).toEqual(previous.conversations);
    });
});
