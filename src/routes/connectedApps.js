import express from 'express';
import { connectedAppsController as c } from '../controllers/connectedAppsController.js';
import { authenticate } from '../middleware/auth.js';

// Applications connectées (04/12/2026, solde de minutes HARX depuis le 05/12/2026) : titulaire de l'entreprise seulement (contrôlé dans le contrôleur par guardCompanyAccess ownerOnly).
const router = express.Router();
router.get('/', authenticate, c.list);
router.post('/', authenticate, c.create);
router.get('/:id/journal', authenticate, c.journal);
router.get('/:id/journal.csv', authenticate, c.journalExport);
router.post('/:id/secret', authenticate, c.rotateSecret);
router.post('/:id/suspend', authenticate, c.suspend);
router.post('/:id/resume', authenticate, c.resume);
router.post('/:id/numbers', authenticate, c.addNumber);
router.put('/:id/billing', authenticate, c.setBilling);
router.delete('/:id', authenticate, c.remove);

export const connectedAppsRoutes = router;
