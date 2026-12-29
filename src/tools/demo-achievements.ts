import type { PrismaService } from '../prisma/prisma.service';
import type {
  AchievementCategory,
  AchievementRarity,
} from '../generated/prisma/client';

const groups = {
  VISITS: {
    field: 'TICKET_PURCHASED',
    icon: 'ticket',
    description: 'Кількість відвіданих сеансів',
  },
  VIP: {
    field: 'VIP_SEAT_BOUGHT',
    icon: 'diamond',
    description: 'Кількість сеансів з квитком VIP',
  },
  BULK: {
    field: 'BULK_TICKET_PURCHASED',
    icon: 'users',
    description: 'Кількість замовлень від чотирьох квитків',
  },
};
const catalog: [
  keyof typeof groups & AchievementCategory,
  number,
  string,
  AchievementRarity,
  number,
][] = [
  ['VISITS', 1, 'Перший сеанс', 'COMMON', 0],
  ['VISITS', 3, 'У ритмі кіно', 'COMMON', 0],
  ['VISITS', 5, 'Постійний глядач', 'UNCOMMON', 0],
  ['VISITS', 12, 'Кіноман', 'RARE', 25],
  ['VISITS', 24, 'Кіноексперт', 'EPIC', 50],
  ['VISITS', 50, 'Легенда кінозалу', 'LEGENDARY', 0],
  ['VIP', 1, 'Особливий комфорт', 'UNCOMMON', 0],
  ['VIP', 5, 'Цінитель комфорту', 'RARE', 0],
  ['VIP', 10, 'VIP-легенда', 'EPIC', 0],
  ['BULK', 1, 'Разом веселіше', 'UNCOMMON', 0],
  ['BULK', 3, 'Організатор', 'RARE', 0],
  ['BULK', 5, 'Душа компанії', 'EPIC', 0],
];

export async function seedDemoAchievements(db: PrismaService) {
  await db.$transaction(
    catalog.map(([category, target, name, rarity, rewardPoints], index) => {
      const { field, icon, description } = groups[category];
      const code = category + '_' + target;
      const data = {
        category,
        name,
        rarity,
        rewardPoints,
        description: description + ' — ' + target + '.',
        icon,
        sortOrder: index + 1,
        strategy: 'THRESHOLD' as const,
        isSecret: false,
        isActive: true,
        criteria: { field, operator: 'gte', target },
      };
      return db.achievement.upsert({
        where: { code },
        create: { code, ...data },
        update: data,
      });
    }),
  );
}
