/**
 * Default content for the "Become a Macaw Professional" page. Admins can
 * change every field from the Admin Panel; these apply until they do.
 * Icons are Ionicons outline names used by the customer app.
 */
const DEFAULT_PARTNER_PAGE = {
  enabled: true,
  hero: {
    eyebrow: 'Work on your terms',
    title: 'Grow your beauty career with Macaw',
    subtitle: 'Get regular bookings from customers near you, with flexible hours and weekly payouts.',
    imageUrl: '',
  },
  stats: [
    { value: 'Weekly', label: 'payouts' },
    { value: 'Flexible', label: 'working hours' },
    { value: 'Free', label: 'training' },
  ],
  benefitsTitle: 'Why professionals choose Macaw',
  benefits: [
    { icon: 'wallet-outline',           title: 'Steady earnings',     text: 'Get bookings every week and earn more as your rating grows.' },
    { icon: 'time-outline',             title: 'Your own hours',      text: 'Choose the days and times you want to work.' },
    { icon: 'shield-checkmark-outline', title: 'Safety first',        text: 'Verified customers and a support team for every booking.' },
    { icon: 'school-outline',           title: 'Training and growth', text: 'Learn new services and techniques with our experts.' },
  ],
  stepsTitle: 'How to join',
  steps: [
    { title: 'Send your details',  text: 'Fill in a short form. It takes a minute.' },
    { title: 'We reach out to you', text: 'Our team reviews your request and reaches out to you.' },
    { title: 'Complete your profile', text: 'Sign in to the Macaw Partner app and upload your documents.' },
    { title: 'Start earning',      text: 'Once verified, you start receiving bookings.' },
  ],
  faqTitle: 'Questions',
  faqs: [
    { q: 'Who can join Macaw?', a: 'Trained beauticians, hair stylists, makeup artists, spa therapists and other beauty and wellness professionals.' },
    { q: 'Is there a joining fee?', a: 'No. Sending your details and joining is free.' },
    { q: 'When do I get paid?', a: 'Your earnings are paid out every week to your bank account.' },
    { q: 'What documents will I need?', a: 'Your Aadhaar, PAN, a bank proof and your skill certificate. You upload them in the Partner app after your request is approved.' },
  ],
  form: {
    title: 'Send your details',
    subtitle: 'Our team will reach out to you within 2 working days.',
    professions: ['Beautician', 'Hair stylist', 'Makeup artist', 'Spa therapist', 'Nail technician', 'Mehendi artist'],
    cities: [],
    submitLabel: 'Submit',
    successTitle: 'Request received',
    successText: 'Thank you. Our team will review your details and reach out to you soon. Once approved, you can sign in to the Macaw Partner app with this number.',
  },
  ctaLabel: 'Register now',
  contact: { phone: '', email: '' },
};

module.exports = { DEFAULT_PARTNER_PAGE };
