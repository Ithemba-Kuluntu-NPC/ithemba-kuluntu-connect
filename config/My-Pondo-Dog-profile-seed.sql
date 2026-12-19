-- V8.1 exact dog catalogue; family target 1000 is a technical placeholder only.
-- Apply after 0004, before public API switch. No payment records created.
INSERT INTO sponsorship_profiles (id,label,kind,target_cents,accepts_sponsors,availability) VALUES
('amazi','Amazi, Tombi & Tommy','pack',10500,1,'target'),
('isidudu','Isidudu','dog',3500,1,'target'),
('dumasi','Dumasi','dog',3500,1,'target'),
('sweety','Sweety, Nala & Bonbon','pack',10500,1,'target'),
('zola','Zola & Ziki','pack',7000,1,'target'),
('kalla','Kalla, Salt & Sila','pack',10500,1,'target'),
('fighter','Fighter','dog',3500,1,'target'),
('lotte','Lotte','dog',4500,1,'target'),
('sunny','Sunny','dog',4500,1,'target'),
('mango','Mango & Banana','pack',15000,1,'target'),
('bunny','Bunny & Panda','pack',15000,1,'target'),
('lakritz','Lakritz & Silver','pack',7000,1,'target'),
('lila','Lila & ihre Welpen','pack',11500,1,'target'),
('honey','Honey, Hazel & Dori','pack',11500,1,'target'),
('otto','Otto, Carrot, Spinach, Hlamvana & Bholani','pack',17500,1,'target'),
('banjo','Banjo','dog',3500,1,'target'),
('snowy','Snowy','dog',3500,1,'target'),
('twsitwsi','Tswitswi & ihre Welpen','pack',15500,1,'target'),
('family','Pondo Dogs Family','family',1000,1,'open')
ON CONFLICT(id) DO NOTHING;
