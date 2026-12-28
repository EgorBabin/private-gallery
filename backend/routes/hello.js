// check work
import express from 'express';

const router = express.Router();

router.get('/hello', (req, res) => {
    void req;
    res.set('Cache-Control', 'no-store');
    res.json({ message: 'Hello from backend!' });
});

export default router;
