'use client';

import type { User } from '@nexus/contracts';
import { createContext, useContext } from 'react';

export const UserContext = createContext<User | null>(null);

export function useUser(): User {
  const user = useContext(UserContext);
  if (!user) throw new Error('Fuera del panel');
  return user;
}
