'use client';
import { createContext, useContext, type ReactNode } from 'react';
import { useChat, type ChatApi } from './useChat';

// One conversation for the whole page. The provider is given a `key` per signed-in user, so signing in or out REMOUNTS it:
// the old conversation is dropped (and any running answer stopped) without any "reset state in an effect" code.
const ChatContext = createContext<ChatApi | null>(null);

export function ChatProvider({ signedIn, onNeedAuth, children }: { signedIn: boolean; onNeedAuth: () => void; children: ReactNode }) {
  const chat = useChat({ signedIn, onNeedAuth });
  return <ChatContext.Provider value={chat}>{children}</ChatContext.Provider>;
}

export function useChatContext(): ChatApi {
  const chat = useContext(ChatContext);
  if (!chat) throw new Error('useChatContext must be used inside <ChatProvider>');
  return chat;
}
