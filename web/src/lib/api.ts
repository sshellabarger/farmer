export interface ConversationSummary {
  id: string;
  phone_number: string;
  context: string;
  last_message_at: string;
  created_at: string;
  user_name: string;
  user_role: string;
  last_message: string | null;
  last_message_direction: string | null;
  message_count: number;
}

export interface ChatMessage {
  id: string;
  conversation_id: string;
  direction: 'inbound' | 'outbound';
  body: string;
  source: string;
  ai_metadata: unknown;
  created_at: string;
}

const API_BASE = '/api';

function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem('farmlink_token');
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {};
  // Only set a JSON content type when there is actually a body. Fastify
  // rejects bodyless requests (e.g. DELETE) that claim application/json
  // with a 400 FST_ERR_CTP_EMPTY_JSON_BODY, which broke all web deletes.
  if (options?.body) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}${path}`, {
    headers,
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || body.message || `API error ${res.status}`);
  }
  // Handle empty bodies (e.g. 204 No Content from DELETE) — res.json() would
  // throw on an empty body, which previously made successful deletes look failed.
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const api = {
  // Auth
  signup: (data: {
    name: string; email: string; phone: string; role: 'farmer' | 'market';
    businessName: string; location: string;
    marketType?: string; deliveryPref?: string; specialty?: string;
  }) =>
    request<{ success: boolean; userId: string; farm: any; market: any }>(
      '/auth/signup',
      { method: 'POST', body: JSON.stringify(data) },
    ),
  checkPhone: (phone: string) =>
    request<{ exists: boolean; user: { name: string; role: string } | null }>(
      '/auth/check-phone',
      { method: 'POST', body: JSON.stringify({ phone }) },
    ),
  requestOtp: (phone: string) =>
    request<{ success: boolean }>('/auth/otp/request', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    }),
  verifyOtp: (phone: string, code: string) =>
    request<{ success: boolean; token: string; user: any; farm: any; market: any }>(
      '/auth/otp/verify',
      { method: 'POST', body: JSON.stringify({ phone, code }) },
    ),
  getMe: () => request<{ user: any; farm: any; market: any }>('/auth/me'),
  invite: (data: { phone: string; name?: string }) =>
    request<{ success: boolean; message: string }>('/invite', { method: 'POST', body: JSON.stringify(data) }),
  registerPush: (token: string) =>
    request<{ success: boolean }>('/push/register', { method: 'POST', body: JSON.stringify({ token }) }),

  // Farms
  getAllFarms: () => request<any>('/farms'),
  getFarm: (id: string) => request<any>(`/farms/${id}`),
  getFarmInventory: (id: string) => request<any>(`/farms/${id}/inventory`),
  getFarmOrders: (id: string) => request<any>(`/farms/${id}/orders`),
  getFarmMarkets: (id: string) => request<any>(`/farms/${id}/markets`),
  addFarmMarket: (farmId: string, data: { name: string; phone?: string; location?: string; type?: string; priority?: number; notification_delay_min?: number }) =>
    request<any>(`/farms/${farmId}/markets`, { method: 'POST', body: JSON.stringify(data) }),
  updateFarmMarket: (farmId: string, relId: string, data: { priority?: number; notification_delay_min?: number; active?: boolean }) =>
    request<any>(`/farms/${farmId}/markets/${relId}`, { method: 'PUT', body: JSON.stringify(data) }),
  getFarmAnalytics: (id: string) => request<any>(`/farms/${id}/analytics`),
  getFarmMessages: (id: string) => request<any>(`/farms/${id}/messages`),

  // Markets
  getAllMarkets: () => request<any>('/markets'),
  getMarket: (id: string) => request<any>(`/markets/${id}`),
  getMarketAvailable: (id: string) => request<any>(`/markets/${id}/available`),
  getMarketOrders: (id: string) => request<any>(`/markets/${id}/orders`),
  getMarketMessages: (id: string) => request<any>(`/markets/${id}/messages`),
  getMarketFarms: (id: string) => request<any>(`/markets/${id}/farms`),

  // Inventory
  getInventory: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/inventory${qs}`);
  },
  createInventory: (data: any) =>
    request<any>('/inventory', { method: 'POST', body: JSON.stringify(data) }),
  updateInventory: (id: string, data: any) =>
    request<any>(`/inventory/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteInventory: (id: string) =>
    request<any>(`/inventory/${id}`, { method: 'DELETE' }),
  // Push this farm's available produce to Local Food Marketplace (ALFN).
  syncToLfm: () =>
    request<{
      configured: boolean;
      pushed: boolean;
      item_count: number;
      message: string;
    }>('/inventory/sync-lfm', { method: 'POST', body: JSON.stringify({}) }),

  // Products
  getProducts: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/products${qs}`);
  },
  createProduct: (data: any) =>
    request<any>('/products', { method: 'POST', body: JSON.stringify(data) }),

  // Orders
  getOrders: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/orders${qs}`);
  },
  getOrder: (id: string) => request<any>(`/orders/${id}`),
  createOrder: (data: any) =>
    request<any>('/orders', { method: 'POST', body: JSON.stringify(data) }),
  updateOrderStatus: (id: string, status: string) =>
    request<any>(`/orders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),

  // Analytics
  getRevenue: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/analytics/revenue${qs}`);
  },
  getTopProducts: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/analytics/top-products${qs}`);
  },
  getMarketBreakdown: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/analytics/market-breakdown${qs}`);
  },

  // Deliveries
  getDeliveries: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/deliveries${qs}`);
  },

  // Recurring orders
  getRecurringOrders: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/recurring-orders${qs}`);
  },
  createRecurringOrder: (data: any) =>
    request<any>('/recurring-orders', { method: 'POST', body: JSON.stringify(data) }),
  updateRecurringOrder: (id: string, data: any) =>
    request<any>(`/recurring-orders/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteRecurringOrder: (id: string) =>
    request<any>(`/recurring-orders/${id}`, { method: 'DELETE' }),

  // Reminders
  getReminders: () => request<any>('/reminders'),
  createReminder: (data: { title: string; frequency: 'daily' | 'weekly'; schedule_days?: string; time: string }) =>
    request<any>('/reminders', { method: 'POST', body: JSON.stringify(data) }),
  updateReminder: (id: string, data: any) =>
    request<any>(`/reminders/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteReminder: (id: string) =>
    request<any>(`/reminders/${id}`, { method: 'DELETE' }),

  // Relationships
  createRelationship: (data: any) =>
    request<any>('/farm-market-rels', { method: 'POST', body: JSON.stringify(data) }),
  updateRelationship: (id: string, data: any) =>
    request<any>(`/farm-market-rels/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  // Directory
  directoryFarms: (params?: { search?: string; market_id?: string }) => {
    const qs = params ? '?' + new URLSearchParams(params as any).toString() : '';
    return request<any>(`/directory/farms${qs}`);
  },
  directoryMarkets: (params?: { search?: string; farm_id?: string }) => {
    const qs = params ? '?' + new URLSearchParams(params as any).toString() : '';
    return request<any>(`/directory/markets${qs}`);
  },
  connectionRequest: (data: { farm_id: string; market_id: string; initiated_by: 'farm' | 'market'; message?: string }) =>
    request<any>('/directory/connect', { method: 'POST', body: JSON.stringify(data) }),
  connectionRespond: (relId: string, accept: boolean) =>
    request<any>(`/directory/connect/${relId}/respond`, { method: 'POST', body: JSON.stringify({ accept }) }),
  pendingConnections: (params?: { farm_id?: string; market_id?: string }) => {
    const qs = params ? '?' + new URLSearchParams(params as any).toString() : '';
    return request<any>(`/directory/connect/pending${qs}`);
  },

  // SMS / Chat
  getConversations: (params?: { role?: string; farm_id?: string; market_id?: string }) => {
    const sp = new URLSearchParams();
    if (params?.role) sp.set('role', params.role);
    if (params?.farm_id) sp.set('farm_id', params.farm_id);
    if (params?.market_id) sp.set('market_id', params.market_id);
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return request<{ conversations: ConversationSummary[] }>(`/sms/conversations${qs}`);
  },
  sendChat: (phone: string, message: string) =>
    request<{ response: string }>('/sms/chat', {
      method: 'POST',
      body: JSON.stringify({ phone, message }),
    }),
  getChatHistory: (phone: string) =>
    request<{ messages: ChatMessage[] }>(`/sms/history/${encodeURIComponent(phone)}`),

  // Profile
  getProfile: () => request<any>('/profile'),
  updateUser: (data: any) =>
    request<any>('/profile/user', { method: 'PUT', body: JSON.stringify(data) }),
  updateFarm: (data: any) =>
    request<any>('/profile/farm', { method: 'PUT', body: JSON.stringify(data) }),
  updateMarket: (data: any) =>
    request<any>('/profile/market', { method: 'PUT', body: JSON.stringify(data) }),

  // Feedback
  getFeedback: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/feedback${qs}`);
  },
  getFeedbackItem: (id: string) => request<any>(`/feedback/${id}`),
  createFeedback: (data: { type: string; title: string; description: string }) =>
    request<any>('/feedback', { method: 'POST', body: JSON.stringify(data) }),
  updateFeedback: (id: string, data: any) =>
    request<any>(`/feedback/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteFeedback: (id: string) =>
    request<any>(`/feedback/${id}`, { method: 'DELETE' }),

  // Admin
  getUtilization: () => request<any>('/admin/utilization'),
  getAdminUsers: () => request<any>('/admin/users'),
  sendBroadcast: (data: { audience: 'farmers' | 'markets' | 'all'; message: string }) =>
    request<any>('/admin/broadcast', { method: 'POST', body: JSON.stringify(data) }),
  getBroadcasts: () => request<any>('/admin/broadcasts'),

  // Admin: wholesale fees and delivery fees
  getFeeRules: () => request<any>('/admin/wholesale/fee-rules'),
  saveFeeRule: (id: string, data: any) =>
    request<any>(`/admin/wholesale/fee-rules/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),

  // Uploads
  uploadImage: async (file: File): Promise<{ url: string; filename: string }> => {
    const formData = new FormData();
    formData.append('file', file);
    const token = getToken();
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${API_BASE}/uploads`, {
      method: 'POST',
      headers,
      body: formData,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || body.message || `Upload failed ${res.status}`);
    }
    return res.json();
  },
};
