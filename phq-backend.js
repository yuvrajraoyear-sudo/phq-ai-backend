// PHQ AI — Complete Backend
// Deploy this to Vercel. Set environment variables in Vercel dashboard.
// Required env vars:
//   SUPABASE_URL
//   SUPABASE_ANON_KEY
//   SUPABASE_SERVICE_ROLE_KEY
//   OPENAI_API_KEY

const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');

const app = express();
app.use(cors());
app.use(express.json());

// These read from Vercel environment variables — you never hardcode keys
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ─── HEALTH CHECK ────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'PHQ AI is running', time: new Date().toISOString() });
});

// ─── AUTH MIDDLEWARE ─────────────────────────────────────
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Missing token' });

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: 'Invalid token' });

  const { data: profile } = await supabase
    .from('app_users')
    .select('role, outlet, full_name')
    .eq('id', data.user.id)
    .single();

  req.user = { id: data.user.id, ...profile };
  next();
}

// ─── DASHBOARD ───────────────────────────────────────────
app.get('/api/dashboard', async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
    const monthStart = today.slice(0, 8) + '01';

    const [todayOrders, weekOrders, monthOrders, reservations] = await Promise.all([
      supabase.from('orders').select('total, covers').gte('order_time', today),
      supabase.from('orders').select('total, covers').gte('order_time', weekAgo),
      supabase.from('orders').select('total, covers').gte('order_time', monthStart),
      supabase.from('reservations').select('id', { count: 'exact', head: true })
        .gte('reserved_for', today)
        .lte('reserved_for', `${today}T23:59:59`)
        .neq('status', 'cancelled'),
    ]);

    const agg = (rows) => {
      const data = rows.data ?? [];
      const revenue = data.reduce((s, o) => s + Number(o.total || 0), 0);
      const covers = data.reduce((s, o) => s + Number(o.covers || 0), 0);
      return { revenue, covers, avgBill: covers ? Math.round(revenue / covers) : 0 };
    };

    res.json({
      today: agg(todayOrders),
      week: agg(weekOrders),
      month: agg(monthOrders),
      reservationsTonight: reservations.count ?? 0,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── ASK JARVIS (AI COO) ─────────────────────────────────
app.post('/api/ask', async (req, res) => {
  try {
    const { query } = req.body;
    if (!query) return res.status(400).json({ error: 'query is required' });

    const today = new Date().toISOString().slice(0, 10);

    // Fetch relevant data to give AI context
    const [revenueToday, recentEvents, inventoryAlerts, topStaff] = await Promise.all([
      supabase.from('orders').select('total').gte('order_time', today),
      supabase.from('events').select('name, category, status, event_date, forecast_revenue').order('event_date', { ascending: false }).limit(10),
      supabase.from('inventory_items').select('name, current_stock, reorder_level, avg_daily_usage').lte('current_stock', supabase.raw('reorder_level')).limit(10),
      supabase.from('staff_performance').select('ai_score, employees(full_name, designation)').order('ai_score', { ascending: false }).limit(5),
    ]);

    const todayRevenue = (revenueToday.data ?? []).reduce((s, o) => s + Number(o.total || 0), 0);

    const context = `
You are PHQ, the AI Chief Operating Officer for Play Haus and Paradiso — two premium hospitality venues in Delhi.
Today is ${today}.

LIVE DATA:
- Today's revenue so far: ₹${todayRevenue.toLocaleString('en-IN')}
- Recent events: ${JSON.stringify(recentEvents.data ?? [])}
- Low inventory items: ${JSON.stringify(inventoryAlerts.data ?? [])}
- Top staff by AI score: ${JSON.stringify(topStaff.data ?? [])}

Answer the owner's question concisely. Lead with the number or key fact. Use ₹ and lakhs format where natural. Be sharp and executive — no fluff.
    `;

    const response = await openai.chat.completions.create({
      model: 'gpt-4o',
      temperature: 0.2,
      messages: [
        { role: 'system', content: context },
        { role: 'user', content: query },
      ],
    });

    const answer = response.choices[0].message.content;

    // Save conversation
    await supabase.from('ai_conversations').insert({
      query,
      response: answer,
      was_voice: false,
    });

    res.json({ answer });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── EVENTS ──────────────────────────────────────────────
app.get('/api/events', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('event_pnl')
      .select('*')
      .order('event_date', { ascending: false })
      .limit(50);
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/events', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('events')
      .insert(req.body)
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── CUSTOMERS ───────────────────────────────────────────
app.get('/api/customers', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('customers')
      .select('*')
      .order('lifetime_spend', { ascending: false })
      .limit(100);
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/customers', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('customers')
      .insert(req.body)
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── INVENTORY ───────────────────────────────────────────
app.get('/api/inventory', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('inventory_items')
      .select('*, suppliers(name)')
      .order('name');
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/inventory/alerts', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('inventory_alerts')
      .select('*')
      .order('days_remaining');
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── STAFF ───────────────────────────────────────────────
app.get('/api/staff', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('employees')
      .select('*')
      .eq('is_active', true)
      .order('full_name');
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/staff/rankings', async (req, res) => {
  try {
    const month = req.query.month || new Date().toISOString().slice(0, 7);
    const { data, error } = await supabase
      .from('staff_performance')
      .select('*, employees(full_name, designation, outlet)')
      .eq('period_month', `${month}-01`)
      .order('ai_score', { ascending: false });
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── RESERVATIONS ────────────────────────────────────────
app.get('/api/reservations', async (req, res) => {
  try {
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const { data, error } = await supabase
      .from('reservations')
      .select('*, customers(full_name, phone, tags)')
      .gte('reserved_for', `${date}T00:00:00`)
      .lte('reserved_for', `${date}T23:59:59`)
      .neq('status', 'cancelled')
      .order('reserved_for');
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/reservations', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('reservations')
      .insert(req.body)
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── MARKETING AI ────────────────────────────────────────
app.post('/api/marketing/generate', async (req, res) => {
  try {
    const { outlet, brief, contentType } = req.body;

    const prompt = `You are the marketing head for ${outlet === 'paradiso' ? 'Paradiso, a premium pizzeria-café in Delhi' : 'Play Haus, a premium events and entertainment venue in Delhi'}.
Create a ${contentType || 'post'} for: "${brief}".
Respond ONLY with JSON — no markdown, no backticks:
{"caption":"...","hashtags":["..."],"hook":"...","script":"...","cta":"...","music_suggestion":"..."}`;

    const response = await openai.chat.completions.create({
      model: 'gpt-4o',
      temperature: 0.8,
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
    });

    const creative = JSON.parse(response.choices[0].message.content);
    res.json(creative);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── FINANCE SUMMARY ─────────────────────────────────────
app.get('/api/finance/summary', async (req, res) => {
  try {
    const month = req.query.month || new Date().toISOString().slice(0, 7);
    const from = `${month}-01`;
    const nextMonth = new Date(from);
    nextMonth.setMonth(nextMonth.getMonth() + 1);
    const to = nextMonth.toISOString().slice(0, 10);

    const [revenue, expenses, payroll] = await Promise.all([
      supabase.from('orders').select('total').gte('order_time', from).lt('order_time', to),
      supabase.from('expenses').select('category, amount').gte('expense_date', from).lt('expense_date', to),
      supabase.from('payroll').select('net_pay').eq('period_month', from),
    ]);

    const totalRevenue = (revenue.data ?? []).reduce((s, o) => s + Number(o.total || 0), 0);
    const totalExpenses = (expenses.data ?? []).reduce((s, e) => s + Number(e.amount || 0), 0);
    const totalPayroll = (payroll.data ?? []).reduce((s, p) => s + Number(p.net_pay || 0), 0);
    const netProfit = totalRevenue - totalExpenses - totalPayroll;

    res.json({
      month,
      revenue: totalRevenue,
      expenses: totalExpenses,
      payroll: totalPayroll,
      netProfit,
      marginPct: totalRevenue ? Math.round((netProfit / totalRevenue) * 1000) / 10 : 0,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = app;
