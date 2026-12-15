const article = (code: string, number: number) => `https://law.moj.gov.tw/LawClass/LawSingle.aspx?pcode=${code}&flno=${number}`;

export const legalInsights = [
	{
		topic: "消費",
		question: "網購收到的東西不喜歡，可以退嗎？",
		answer: "一般網購有七天解除權，從收到商品或接受服務後起算。客製化商品等情形可能有例外。",
		source: "消費者保護法第 19 條",
		url: article("J0170001", 19)
	},
	{
		topic: "日常生活",
		question: "在商場撿到錢包，可以交給服務台嗎？",
		answer: "在公共場所撿到遺失物，可以向該場所的管理人報告並交存。撿到東西的人也可以通知失主或報告警察。",
		source: "民法第 803 條",
		url: article("B0000001", 803)
	},
	{
		topic: "創作",
		question: "拍的照片要先登記才有著作權嗎？",
		answer: "符合著作權保護條件的照片，在創作完成時就享有著作權。法律有特別規定的情形，依該規定處理。",
		source: "著作權法第 10 條",
		url: article("J0070017", 10)
	},
	{
		topic: "家庭",
		question: "辦完婚宴，法律上就算結婚了嗎？",
		answer: "依民法，結婚須立書面、有兩位以上證人簽名，並由雙方向戶政機關辦理登記。",
		source: "民法第 982 條",
		url: article("B0000001", 982)
	},
	{
		topic: "個人資料",
		question: "可以向 App 業者要一份自己的個資嗎？",
		answer: "個資法保障查詢、閱覽與請求複製本等權利。依法可行使的權利，業者不能用服務條款事先要求你放棄。",
		source: "個人資料保護法第 3 條",
		url: article("I0050021", 3)
	},
	{
		topic: "動物保護",
		question: "想把寵物送養，能直接留在公園等人帶走嗎？",
		answer: "飼主不得棄養。如果已經無法照顧，法律允許交由動物收容處所或地方主管機關指定的場所收容。",
		source: "動物保護法第 5 條",
		url: article("M0060027", 5)
	},
	{
		topic: "公民參與",
		question: "想看一份政策文件，可以向政府申請嗎？",
		answer: "符合法定資格的人可以向機關申請政府資訊。涉及隱私或其他依法限制公開的內容，仍須依相關規定處理。",
		source: "政府資訊公開法第 9 條",
		url: article("I0020026", 9)
	},
	{
		topic: "民事權利",
		question: "民法規定幾歲成年？",
		answer: "民法以滿 18 歲為成年。民法的成年年齡是一項民事規則，其他事項的年齡門檻要看各自的法律。",
		source: "民法第 12 條",
		url: article("B0000001", 12)
	}
] as const;
