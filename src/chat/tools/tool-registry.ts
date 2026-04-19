export const TOOL_ROLES: Record<string, string[]> = {
  search_anything: ['OWNER', 'ADMIN', 'STAFF', 'VIEWER'],
  get_product_stock: ['OWNER', 'ADMIN', 'STAFF', 'VIEWER'],
  get_low_stock: ['OWNER', 'ADMIN', 'STAFF', 'VIEWER'],
  get_dashboard_summary: ['OWNER', 'ADMIN'],
  get_top_customers: ['OWNER', 'ADMIN'],
  get_top_suppliers: ['OWNER', 'ADMIN'],
  get_pending_receivables: ['OWNER', 'ADMIN'],
  get_pending_payables: ['OWNER', 'ADMIN'],
  get_cash_position: ['OWNER', 'ADMIN'],
  get_sales_summary: ['OWNER', 'ADMIN'],
  get_profit_and_loss: ['OWNER', 'ADMIN'],
  get_customer_balance: ['OWNER', 'ADMIN'],
  get_supplier_balance: ['OWNER', 'ADMIN'],
  get_recent_transactions: ['OWNER', 'ADMIN'],
};

const PERIOD_ENUM = ['today', 'yesterday', 'this_week', 'this_month', 'last_7_days', 'last_30_days', 'this_year'];

export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'search_anything',
      description: 'Search across customers, suppliers, products, and payment accounts by keyword.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search keyword' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_product_stock',
      description: 'Get current stock level, average cost, and stock value for a specific product by name or SKU.',
      parameters: {
        type: 'object',
        properties: {
          name_or_sku: { type: 'string', description: 'Product name (partial match) or SKU' },
        },
        required: ['name_or_sku'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_low_stock',
      description: 'List all products with stock at or below the given threshold.',
      parameters: {
        type: 'object',
        properties: {
          threshold: { type: 'number', description: 'Quantity threshold (default: 10)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_dashboard_summary',
      description: "Get high-level business KPIs: today's sales, total receivables, payables, overdue amounts, and cash.",
      parameters: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: PERIOD_ENUM, description: 'Time period (default: today)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_top_customers',
      description: 'Get the customers with the highest outstanding receivable balances.',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'How many customers to return (default: 5)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_top_suppliers',
      description: 'Get the suppliers with the highest outstanding payable balances.',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'How many suppliers to return (default: 5)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_pending_receivables',
      description: 'Get all customers with unpaid outstanding balances (pending receivables).',
      parameters: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: PERIOD_ENUM, description: 'As-of date (default: today)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_pending_payables',
      description: 'Get all suppliers with unpaid outstanding balances (pending payables).',
      parameters: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: PERIOD_ENUM, description: 'As-of date (default: today)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_cash_position',
      description: 'Get current balance across all cash, bank, wallet, and card accounts.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_sales_summary',
      description: 'Get revenue, cost of goods sold, and gross profit for a time period.',
      parameters: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: PERIOD_ENUM, description: 'Time period' },
        },
        required: ['period'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_profit_and_loss',
      description: 'Get the full P&L statement: revenue, COGS, operating expenses, and net income for a period.',
      parameters: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: PERIOD_ENUM, description: 'Time period' },
        },
        required: ['period'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_customer_balance',
      description: 'Get receivable balance and transaction breakdown for a specific customer by name.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Customer name (partial match)' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_supplier_balance',
      description: 'Get payable balance and transaction breakdown for a specific supplier by name.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Supplier name (partial match)' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_recent_transactions',
      description: 'Get recent posted transactions, optionally filtered by transaction type.',
      parameters: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['PURCHASE', 'SALE', 'SUPPLIER_PAYMENT', 'CUSTOMER_PAYMENT', 'SUPPLIER_RETURN', 'CUSTOMER_RETURN', 'INTERNAL_TRANSFER', 'ADJUSTMENT'],
            description: 'Filter by type (optional)',
          },
          limit: { type: 'number', description: 'Max results (default: 10, max: 30)' },
        },
        required: [],
      },
    },
  },
] as const;
