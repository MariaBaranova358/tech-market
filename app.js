const express = require('express');
const path = require('path');
const session = require('express-session')
const { body, validationResult } = require('express-validator');
const bcrypt = require('bcrypt')
const pool = require('./db');
require('dotenv').config();



console.log('DB =', process.env.DB_NAME, '| USER =', process.env.DB_USER);

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(express.static(path.join(__dirname, 'public')));
app.use('/bootstrap', express.static(path.join(__dirname, 'node_modules/bootstrap/dist')));
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: 'secret123',
  resave: false,
  saveUninitialized: false,
}));

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  next();
});

// Главная
app.get('/', (req, res) => {
  res.render('index', { title: 'Главная' });
});

// Каталог — сортировка, фильтр по категории
app.get('/catalog', async (req, res) => {
  const { sort = 'new', category = '' } = req.query;

  let orderBy = 'p.created_at DESC';           // по новизне (по умолчанию)
  if (sort === 'year') orderBy = 'p.year DESC';
  if (sort === 'name') orderBy = 'p.name ASC';
  if (sort === 'price') orderBy = 'p.price ASC';

  let sql = `
    SELECT p.*, c.name AS category_name
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.stock > 0
  `;
  const params = [];

  if (category) {
    sql += ' AND p.category_id = $1';
    params.push(category);
  }

  sql += ' ORDER BY ' + orderBy;

  const products = await pool.query(sql, params);
  const categories = await pool.query('SELECT * FROM categories ORDER BY id');

  res.render('catalog', {
    title: 'Каталог',
    products: products.rows,
    categories: categories.rows,
    sort,
    category,
  });
});

// Страница товара
app.get('/product/:id', async (req, res) => {
  const r = await pool.query(
    'SELECT * FROM products WHERE id = $1 AND stock > 0',
    [req.params.id]
  );

  if (!r.rows.length) {
    return res.redirect('/catalog'); // товара нет или нет в наличии
  }

  res.render('product', {
    title: r.rows[0].name,
    product: r.rows[0],
  });
});

// Контакты
app.get('/contacts', (req, res) => {
  res.render('contacts', { title: 'Контакты' });
});

app.get('/register', (req, res) => {
  res.render('register', { title: 'Регистрация', errors: {}, old: {} });
});

app.get('/login', (req, res) => {
  res.render('login', { title: 'Вход', error: null });
});

app.post('/register',
  body('name').matches(/^[А-Яа-яЁё\s-]+$/).withMessage('Только кириллица, пробел и тире'),
  body('surname').matches(/^[А-Яа-яЁё\s-]+$/).withMessage('Только кириллица, пробел и тире'),
  body('patronymic').optional({ checkFalsy: true }).matches(/^[А-Яа-яЁё\s-]+$/).withMessage('Только кириллица'),
  body('login').matches(/^[A-Za-z0-9-]+$/).withMessage('Только латиница, цифры и тире'),
  body('email').isEmail().withMessage('Некорректный email'),
  body('password').isLength({ min: 6 }).withMessage('Минимум 6 символов'),
  body('password_repeat').custom((v, { req }) => v === req.body.password).withMessage('Пароли не совпадают'),
  body('rules').equals('on').withMessage('Нужно согласие с правилами'),

  async (req, res) => {
    const errors = validationResult(req);
    const errObj = {};
    errors.array().forEach(e => { if (!errObj[e.path]) errObj[e.path] = e.msg; });

    // проверка уникальности
    const u = await pool.query('SELECT id FROM users WHERE login=$1 OR email=$2', [req.body.login, req.body.email]);
    if (u.rows.length) errObj.login = 'Логин или email уже занят';

    if (Object.keys(errObj).length) {
      return res.render('register', { title: 'Регистрация', errors: errObj, old: req.body });
    }

    const hash = await bcrypt.hash(req.body.password, 10);
    await pool.query(
      'INSERT INTO users (name, surname, patronymic, login, email, password, cart_data) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [req.body.name, req.body.surname, req.body.patronymic || null, req.body.login, req.body.email, hash, '[]']
    );
    res.redirect('/login');
  }
);

app.post('/login', async (req, res) => {
  const { login, password } = req.body;
  const r = await pool.query('SELECT * FROM users WHERE login=$1', [login]);
  const user = r.rows[0];

  if (!user || !(await bcrypt.compare(password, user.password))) {
    return res.render('login', { title: 'Вход', error: 'Неверный логин или пароль' });
  }

  req.session.user = { id: user.id, login: user.login, role: user.role, name: user.name };
  res.redirect('/');
});

// Получить корзину с полными данными о товарах
// Прочитать корзину пользователя из БД и подтянуть товары
async function getCart(userId) {
  const u = await pool.query('SELECT cart_data FROM users WHERE id=$1', [userId]);
  const cart = u.rows[0]?.cart_data || [];
  if (!cart.length) return [];

  const ids = cart.map(i => i.product_id);
  const r = await pool.query('SELECT * FROM products WHERE id = ANY($1)', [ids]);

  return cart.map(item => {
    const p = r.rows.find(x => x.id === item.product_id);
    if (!p) return null;
    return { ...p, quantity: item.quantity, total: p.price * item.quantity };
  }).filter(Boolean);
}

// Сохранить корзину в БД
async function saveCart(userId, cart) {
  await pool.query('UPDATE users SET cart_data=$1 WHERE id=$2', [JSON.stringify(cart), userId]);
}

app.get('/cart', async (req, res) => {
  if (!req.session.user) return res.redirect('/login');

  const cart = await getCart(req.session.user.id);
  const total = cart.reduce((s, i) => s + Number(i.total), 0);

  const flash = req.session.flash || null;
  req.session.flash = null;

  res.render('cart', { title: 'Корзина', cart, total, error: null, flash });
});

app.post('/cart/add', async (req, res) => {
  if (!req.session.user) return res.redirect('/login');

  const id = Number(req.body.product_id);
  const userId = req.session.user.id;

  const r = await pool.query('SELECT stock FROM products WHERE id=$1', [id]);
  if (!r.rows.length || r.rows[0].stock < 1) return res.redirect('/catalog');
  const stock = r.rows[0].stock;

  // читаем корзину
  const u = await pool.query('SELECT cart_data FROM users WHERE id=$1', [userId]);
  const cart = u.rows[0].cart_data || [];

  const item = cart.find(i => i.product_id === id);
  if (item) {
    if (item.quantity >= stock) {
      req.session.flash = `На складе только ${stock} шт. этого товара`;
    } else {
      item.quantity++;
    }
  } else {
    cart.push({ product_id: id, quantity: 1 });
  }

  await saveCart(userId, cart);
  res.redirect('/cart');
});

// +1
app.post('/cart/inc', async (req, res) => {
  if (!req.session.user) return res.redirect('/login');

  const id = Number(req.body.product_id);
  const userId = req.session.user.id;

  const u = await pool.query('SELECT cart_data FROM users WHERE id=$1', [userId]);
  const cart = u.rows[0].cart_data || [];

  const item = cart.find(i => i.product_id === id);
  if (item) {
    const r = await pool.query('SELECT stock FROM products WHERE id=$1', [id]);
    const stock = r.rows[0].stock;

    if (item.quantity >= stock) {
      req.session.flash = `На складе только ${stock} шт. этого товара`;
    } else {
      item.quantity++;
      await saveCart(userId, cart);
    }
  }

  res.redirect('/cart');
});

// -1 (если станет 0 — удаляем)
app.post('/cart/dec', async (req, res) => {
  if (!req.session.user) return res.redirect('/login');

  const id = Number(req.body.product_id);
  const userId = req.session.user.id;

  const u = await pool.query('SELECT cart_data FROM users WHERE id=$1', [userId]);
  let cart = u.rows[0].cart_data || [];

  const item = cart.find(i => i.product_id === id);
  if (item) {
    item.quantity--;
    if (item.quantity <= 0) {
      cart = cart.filter(i => i.product_id !== id);
    }
    await saveCart(userId, cart);
  }

  res.redirect('/cart');
});

app.post('/order', async (req, res) => {
  if (!req.session.user) return res.redirect('/login');

  const userId = req.session.user.id;
  const cart = await getCart(userId);
  if (!cart.length) return res.redirect('/cart');

  // проверка пароля
  const u = await pool.query('SELECT password FROM users WHERE id=$1', [userId]);
  const ok = await bcrypt.compare(req.body.password || '', u.rows[0].password);

  if (!ok) {
    const total = cart.reduce((s, i) => s + Number(i.total), 0);
    return res.render('cart', {
      title: 'Корзина',
      cart,
      total,
      error: 'Неверный пароль',
      flash: null,
    });
  }

  // создаём заказ
  const order = await pool.query(
  'INSERT INTO orders (user_id, status) VALUES ($1, $2) RETURNING id',
  [userId, 'Новый']
);
  const orderId = order.rows[0].id;

  // позиции + списание остатков
  for (const item of cart) {
    await pool.query(
      'INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1,$2,$3,$4)',
      [orderId, item.id, item.quantity, item.price]
    );
    await pool.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [
      item.quantity,
      item.id,
    ]);
  }

  // очищаем корзину в БД
  await saveCart(userId, []);

  res.redirect('/profile');
});

// ================= ЛИЧНЫЙ КАБИНЕТ =================

// Страница профиля (список заказов)
app.get('/profile', async (req, res) => {
  if (!req.session.user) return res.redirect('/login');

  const userId = req.session.user.id;

  // Получаем заказы пользователя, отсортированные от новых к старым
 const ordersRes = await pool.query(
  'SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC, id DESC',
  [userId]
);
  const orders = ordersRes.rows;

  // Для каждого заказа получаем товары (наименование и количество)
  for (let order of orders) {
    const itemsRes = await pool.query(
      `SELECT oi.quantity, p.name 
       FROM order_items oi 
       JOIN products p ON p.id = oi.product_id 
       WHERE oi.order_id = $1`,
      [order.id]
    );
    order.items = itemsRes.rows;
  }

  res.render('profile', {
    title: 'Личный кабинет',
    orders: orders,
  });
});

// Удаление заказа (только если статус "Новый")
app.post('/profile/order/delete/:id', async (req, res) => {
  if (!req.session.user) return res.redirect('/login');

  const orderId = req.params.id;
  const userId = req.session.user.id;

  // Проверяем, что заказ принадлежит пользователю и имеет статус "Новый"
  const check = await pool.query(
    'SELECT id FROM orders WHERE id = $1 AND user_id = $2 AND status = $3',
    [orderId, userId, 'Новый']
  );

  if (check.rows.length > 0) {
    // Удаляем заказ (order_items удалятся каскадно, если настроено ON DELETE CASCADE)
    await pool.query('DELETE FROM orders WHERE id = $1', [orderId]);
  }

  res.redirect('/profile');
});



app.listen(PORT, () => {
  console.log(`http://localhost:${PORT}`);
});